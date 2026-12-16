/**
 * Command registration must be idempotent.
 *
 * A restart that reissues command ids makes a Discord client answer "This
 * command is outdated" when the user taps a cached command (live report), so
 * the comparison has to ignore everything Discord echoes back that we did not
 * set — and still notice a real change.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AFK_ACTION_VALUES,
  COMS_ACTION_VALUES,
  DISCORD_AUTOCOMPLETE_LIMIT,
  DISCORD_SLASH_COMMAND_NAMES,
  MCP_ACTION_VALUES,
  MEMORY_ACTION_VALUES,
  MEMORY_CATEGORY_VALUES,
  MEMORY_DREAM_ACTION_VALUES,
  THINKING_LEVEL_VALUES,
  buildGuildCommandPayloads,
  canonicalCommandShape,
  canonicalModelId,
  compareCommandPayloads,
  filterComsPeerChoices,
  filterMcpServerChoices,
  filterModelChoices,
  filterSettingCategoryChoices,
  filterSettingKeyChoices,
  formatAfkStatusResponse,
  formatComsListResponse,
  formatComsQueueResponse,
  formatMcpListResponse,
  formatMcpOpResponse,
  formatMemoryAddResponse,
  formatMemoryDreamResponse,
  formatMemoryForgetResponse,
  formatMemorySearchResponse,
  formatMemoryStatusResponse,
  formatSettingsResponse,
  formatTasksResponse,
} from "../../../extensions/pidash/discord-commands.ts";

const discordJs = createRequire(import.meta.url)("discord.js");

const desired = [
  { name: "status", description: "Show status", type: 1, contexts: [0, 1, 2], integration_types: [0, 1] },
  {
    name: "watch",
    description: "Watch a session",
    type: 1,
    contexts: [0, 1, 2],
    integration_types: [0, 1],
    options: [{ type: 3, name: "session", description: "Session to watch", required: true, autocomplete: true }],
  },
];

/** What Discord reports: our payload plus its own bookkeeping. */
const echoed = [
  {
    id: "1", application_id: "a", version: "9", name: "status", description: "Show status", type: 1,
    contexts: [0, 1, 2], integration_types: [0, 1], dm_permission: false, nsfw: false,
    name_localizations: null, description_localizations: null, options: [],
  },
  {
    id: "2", application_id: "a", version: "9", name: "watch", description: "Watch a session", type: 1,
    contexts: [0, 1, 2], integration_types: [0, 1], dm_permission: false, nsfw: false,
    name_localizations: null, description_localizations: null,
    options: [{
      type: 3, name: "session", description: "Session to watch", required: true, autocomplete: true,
      min_length: null, max_length: null, choices: [], options: [], name_localizations: null,
    }],
  },
];

describe("command payload comparison", () => {
  it("treats Discord's echo fields as no change", () => {
    const result = compareCommandPayloads(echoed, desired);
    assert.equal(result.changed, false, `unexpected diff in ${result.differing.join(", ")}`);
    assert.deepEqual(result.differing, []);
  });

  it("does not depend on order", () => {
    assert.equal(compareCommandPayloads([...echoed].reverse(), desired).changed, false);
  });

  it("detects a changed description", () => {
    const changed = [{ ...desired[0], description: "Different" }, desired[1]];
    const result = compareCommandPayloads(echoed, changed);
    assert.equal(result.changed, true);
    assert.deepEqual(result.differing, ["status"]);
  });

  it("detects a changed context (DM support)", () => {
    const changed = [{ ...desired[0], contexts: [0, 1] }, desired[1]];
    assert.equal(compareCommandPayloads(echoed, changed).changed, true);
  });

  it("reports a removed command", () => {
    const result = compareCommandPayloads(echoed, [desired[0]]);
    assert.equal(result.changed, true);
    assert.deepEqual(result.differing, ["-watch"]);
  });

  it("detects an added command", () => {
    const result = compareCommandPayloads(echoed, [...desired, { name: "async", description: "x", type: 1 }]);
    assert.equal(result.changed, true);
    assert.deepEqual(result.differing, ["+async"], "only the new command is reported");
  });

  it("detects a new option on an existing command", () => {
    const changed = [desired[0], {
      ...desired[1],
      options: [{ type: 3, name: "session", description: "Session to watch", required: true, autocomplete: true },
                { type: 3, name: "mode", description: "extra", required: false }],
    }];
    assert.equal(compareCommandPayloads(echoed, changed).changed, true);
  });

  it("ignores the order of contexts and integration types", () => {
    assert.equal(
      canonicalCommandShape({ name: "a", contexts: [2, 0, 1], integration_types: [1, 0] }),
      canonicalCommandShape({ name: "a", contexts: [0, 1, 2], integration_types: [0, 1] }),
    );
  });
});

describe("guild scope fields", () => {
  // Discord returns contexts/integration_types as null for guild commands while
  // still honouring them from the application registration. Comparing them per
  // guild made every restart look changed and reissued command ids.
  const guildLive = desired.map((command: any) => ({ ...command, id: "1", contexts: null, integration_types: null }));

  it("ignores registration fields for a guild scope", () => {
    const result = compareCommandPayloads(guildLive, desired);
    assert.equal(result.changed, false, `unexpected diff in ${result.differing.join(", ")}`);
  });

  it("still notices a description change at guild scope", () => {
    const changed = [{ ...desired[0], description: "new text" }, desired[1]];
    assert.equal(compareCommandPayloads(guildLive, changed).changed, true);
  });

  it("shapes a guild command without the null registration fields", () => {
    const withFields = canonicalCommandShape(desired[0]);
    const withoutFields = canonicalCommandShape({ ...desired[0], contexts: null, integration_types: null });
    assert.notEqual(withFields, withoutFields, "the two scopes are not comparable as-is");
    assert.equal(withoutFields, canonicalCommandShape({ ...desired[0], contexts: null, integration_types: null }, { scopeFields: false }));
  });
});

describe("guild slash command schemas (#1826)", () => {
  const payloads = buildGuildCommandPayloads({
    SlashCommandBuilder: discordJs.SlashCommandBuilder,
    ContextMenuCommandBuilder: discordJs.ContextMenuCommandBuilder,
    ApplicationCommandType: discordJs.ApplicationCommandType,
    InteractionContextType: discordJs.InteractionContextType,
    ApplicationIntegrationType: discordJs.ApplicationIntegrationType,
  });

  const byName = (name: string) => payloads.find((cmd: any) => cmd.name === name);

  it("enables autocomplete on /model value", () => {
    const model = byName("model");
    assert.ok(model, "expected /model command");
    const opt = model.options?.find((o: any) => o.name === "value");
    assert.ok(opt, "expected value option on /model");
    assert.equal(opt.autocomplete, true);
    assert.notEqual(opt.required, true);
  });

  it("configures fixed thinking-level choices on /thinking value", () => {
    const thinking = byName("thinking");
    assert.ok(thinking, "expected /thinking command");
    const opt = thinking.options?.find((o: any) => o.name === "value");
    assert.ok(opt, "expected value option on /thinking");
    assert.deepEqual(
      opt.choices?.map((c: any) => c.value),
      [...THINKING_LEVEL_VALUES],
    );
  });

  it("registers /tasks as a guild-scoped slash command", () => {
    const tasks = byName("tasks");
    assert.ok(tasks, "expected /tasks command");
    assert.deepEqual(tasks.contexts, [discordJs.InteractionContextType.Guild]);
    assert.deepEqual(tasks.integration_types, [discordJs.ApplicationIntegrationType.GuildInstall]);
  });

  it("registers /afk with on, off, and status choices", () => {
    const afk = byName("afk");
    assert.ok(afk, "expected /afk command");
    const opt = afk.options?.find((o: any) => o.name === "action");
    assert.ok(opt, "expected action option on /afk");
    assert.deepEqual(
      opt.choices?.map((c: any) => c.value),
      [...AFK_ACTION_VALUES],
    );
    assert.deepEqual(afk.contexts, [discordJs.InteractionContextType.Guild]);
  });
});

describe("filterModelChoices (#1826)", () => {
  it("formats provider/model-id without duplicating an existing provider prefix", () => {
    assert.equal(canonicalModelId({ id: "claude-sonnet-4-5", provider: "anthropic" }), "anthropic/claude-sonnet-4-5");
    assert.equal(canonicalModelId({ id: "anthropic/claude-sonnet-4-5", provider: "anthropic" }), "anthropic/claude-sonnet-4-5");
    assert.equal(canonicalModelId({ id: "gpt-5" }), "gpt-5");
  });

  it("filters models by user query across provider, id, and name", () => {
    const models = [
      { id: "claude-sonnet-4-5", provider: "anthropic", name: "Claude Sonnet 4.5" },
      { id: "gemini-2.5-pro", provider: "google", name: "Gemini 2.5 Pro" },
      { id: "gpt-5", provider: "openai", name: "GPT-5" },
    ];
    const filtered = filterModelChoices(models, "google gem");
    assert.deepEqual(filtered, [{ name: "google/gemini-2.5-pro", value: "google/gemini-2.5-pro" }]);
  });

  it("prioritizes the current model and provider when query is empty", () => {
    const models = [
      { id: "gpt-5", provider: "openai" },
      { id: "claude-opus-4-6", provider: "anthropic" },
      { id: "claude-sonnet-4-5", provider: "anthropic" },
    ];
    const choices = filterModelChoices(models, "", "anthropic/claude-sonnet-4-5");
    assert.equal(choices[0]?.value, "anthropic/claude-sonnet-4-5");
    assert.match(choices[0]?.name ?? "", /^✓ /);
    assert.equal(choices[1]?.value, "anthropic/claude-opus-4-6");
    assert.equal(choices[2]?.value, "openai/gpt-5");
  });

  it("caps autocomplete results at Discord's 25-choice limit and deduplicates values", () => {
    const models = [
      { id: "m-0", provider: "p" },
      { id: "m-0", provider: "p" },
      ...Array.from({ length: 40 }, (_, i) => ({ id: `m-${i + 1}`, provider: "p" })),
    ];
    const choices = filterModelChoices(models, "");
    assert.equal(choices.length, DISCORD_AUTOCOMPLETE_LIMIT);
    assert.equal(new Set(choices.map((c) => c.value)).size, DISCORD_AUTOCOMPLETE_LIMIT);
  });
});

describe("formatTasksResponse & formatAfkStatusResponse (#1826)", () => {
  it("formats open tasks sorted with in_progress first and counts completed tasks", () => {
    const text = formatTasksResponse(
      {
        tasks: [
          { id: "2", subject: "Pending task", status: "pending", assignee: "llm", blockedBy: ["1"] },
          { id: "1", subject: "Active task", status: "in_progress", assignee: "user" },
          { id: "3", subject: "Done task", status: "completed" },
        ],
      },
      "pi-config",
    );
    assert.match(text, /Open tasks — pi-config.*2 open · 1 completed/);
    assert.ok(text.indexOf("#1") < text.indexOf("#2"));
    assert.match(text, /`\[you\]` Active task/);
    assert.match(text, /blocked by #1/);
    assert.doesNotMatch(text, /Done task/);
  });

  it("reports cleanly when no open tasks remain", () => {
    const text = formatTasksResponse({ tasks: [{ id: "1", subject: "Done", status: "completed" }] }, "demo");
    assert.match(text, /No open tasks \(1 completed\)/);
  });

  it("bounds large blockedBy lists so one task never hides later open tasks", () => {
    const manyBlockers = Array.from({ length: 120 }, (_, i) => String(i + 10));
    const text = formatTasksResponse(
      {
        tasks: [
          { id: "1", subject: "Heavily blocked task", status: "in_progress", blockedBy: manyBlockers },
          { id: "2", subject: "Follow-up task", status: "pending" },
        ],
      },
      "pi-config",
    );
    assert.ok(text.length <= 2000, `expected reply <= 2000 chars, got ${text.length}`);
    assert.match(text, /\+115 more/);
    assert.match(text, /Follow-up task/);
  });

  it("formats AFK status for global, session-local, and inactive states", () => {
    assert.match(
      formatAfkStatusResponse({ globalPresence: { version: 1, away: true, reason: "manual", activatedAt: 1_750_000_000_000 } }),
      /AFK is ON.*global/,
    );
    assert.match(
      formatAfkStatusResponse({
        globalPresence: { version: 1, away: false },
        session: { afkActive: true, afkScope: "local" },
        sessionName: "pi-config",
      }),
      /AFK is ON.*session-local.*pi-config/,
    );
    assert.match(
      formatAfkStatusResponse({ globalPresence: null, session: { afkActive: false } }),
      /AFK is OFF/,
    );
  });
});

describe("guild slash command schemas (#1843)", () => {
  const payloads = buildGuildCommandPayloads({
    SlashCommandBuilder: discordJs.SlashCommandBuilder,
    ContextMenuCommandBuilder: discordJs.ContextMenuCommandBuilder,
    ApplicationCommandType: discordJs.ApplicationCommandType,
    InteractionContextType: discordJs.InteractionContextType,
    ApplicationIntegrationType: discordJs.ApplicationIntegrationType,
  });

  const byName = (name: string) => payloads.find((cmd: any) => cmd.name === name);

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
    const keyChoices = filterSettingKeyChoices("outside_cwd");
    assert.ok(keyChoices.some((c) => c.value === "outside_cwd_access"));
    assert.ok(keyChoices.find((c) => c.value === "outside_cwd_access")?.name.includes("🔒"));
  });

  it("filters setting categories for /settings autocomplete", () => {
    const catChoices = filterSettingCategoryChoices("enforcement");
    assert.ok(catChoices.some((c) => c.value.toLowerCase() === "enforcement"));
  });
});

describe("response formatters (#1843)", () => {
  it("formats MCP server list with status indicators", () => {
    const listText = formatMcpListResponse(
      { servers: [{ name: "jira", status: "connected", tools: 4 }, { name: "slack", status: "failed", error: "auth expired" }] },
      "pi-config",
    );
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

  it("labels TERMINAL_ONLY_SETTING_KEYS as terminal-only in formatSettingsResponse", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "discord-settings-term-"));
    try {
      const piDir = path.join(tmpDir, ".pi");
      fs.mkdirSync(piDir, { recursive: true });
      fs.writeFileSync(
        path.join(piDir, "pi-config-settings.json"),
        JSON.stringify({ outside_cwd_access: "deny" }),
        "utf8",
      );
      const keyView = formatSettingsResponse(tmpDir, { key: "outside_cwd_access", sessionName: "demo" });
      assert.match(keyView, /terminal-only/);
      assert.match(keyView, /Read-only/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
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
