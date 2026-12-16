/**
 * Focused unit tests for Discord turn & session control commands (#1845):
 * `/steer`, `/followup`, `/undo`, `/redo`, `/new-session`.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { after, describe, it } from "node:test";
import {
  DISCORD_AUTOCOMPLETE_LIMIT,
  DISCORD_SLASH_COMMAND_NAMES,
  NEW_SESSION_SID_VALUE_PREFIX,
  buildGuildCommandPayloads,
  collectKnownProjectPaths,
  filterCwdChoices,
  formatNewSessionResponse,
  formatSnapshotResultResponse,
  formatTurnControlReply,
  validateNewSessionCwd,
} from "../../../extensions/pidash/discord-commands.ts";

const discordJs = createRequire(import.meta.url)("discord.js");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-discord-commands-"));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("guild slash command registration for turn/session controls (#1845)", () => {
  const payloads = buildGuildCommandPayloads({
    SlashCommandBuilder: discordJs.SlashCommandBuilder,
    ContextMenuCommandBuilder: discordJs.ContextMenuCommandBuilder,
    ApplicationCommandType: discordJs.ApplicationCommandType,
    InteractionContextType: discordJs.InteractionContextType,
    ApplicationIntegrationType: discordJs.ApplicationIntegrationType,
  });
  const byName = (name: string) => payloads.find((cmd: any) => cmd.name === name);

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
