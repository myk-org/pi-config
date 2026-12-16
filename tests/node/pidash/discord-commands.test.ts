/**
 * Unit tests for Discord slash command schemas, autocomplete filters, and response formatters (#1843).
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  COMS_ACTION_VALUES,
  DISCORD_SLASH_COMMAND_NAMES,
  MCP_ACTION_VALUES,
  MEMORY_ACTION_VALUES,
  MEMORY_CATEGORY_VALUES,
  MEMORY_DREAM_ACTION_VALUES,
  buildGuildCommandPayloads,
  filterComsPeerChoices,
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
  formatSettingsResponse,
} from "../../../extensions/pidash/discord-commands.ts";

const discordJs = createRequire(import.meta.url)("discord.js");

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
