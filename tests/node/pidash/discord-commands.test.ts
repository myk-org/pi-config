/**
 * Unit tests for Discord slash command schemas, autocomplete filters, and response formatters
 * (#1843 and #1845: `/steer`, `/followup`, `/undo`, `/redo`, `/new-session`, `/mcp`, `/coms`,
 * `/memory`, and read-only `/settings`).
 */
import assert from "node:assert/strict";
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
  buildGuildCommandPayloads,
  collectKnownProjectPaths,
  filterComsPeerChoices,
  filterCwdChoices,
  filterMcpServerChoices,
  filterSettingCategoryChoices,
  filterSettingKeyChoices,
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
  validateNewSessionCwd,
} from "../../../extensions/pidash/discord-commands.ts";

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
