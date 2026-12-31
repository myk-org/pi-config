/**
 * Unit tests for Discord slash command schemas, autocomplete filters, interactive controls,
 * and response formatters (#1843, #1845, and #1846: `/steer`, `/followup`, `/undo`, `/redo`,
 * `/new-session`, `/tasks`, `/worktrees`, `/usage`, `/mcp`, `/coms`, `/memory`, and read-only `/settings`).
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
  formatSettingsResponse,
  resolveWorktreeTarget,
  validateNewSessionCwd,
} from "../../../extensions/pidash/discord-commands.ts";
import type { WorktreeItem } from "../../../extensions/shared/types.ts";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-discord-commands-"));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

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

describe("worktrees autocomplete, formatting, and confirmation controls (#1846)", () => {
  it("resolves worktree targets by relative path or branch name", () => {
    const wt = makeWorktree({ path: "/repo/.worktrees/foo", relativePath: ".worktrees/foo", branch: "feat/foo" });
    assert.equal(resolveWorktreeTarget([wt], ".worktrees/foo")?.path, "/repo/.worktrees/foo");
    assert.equal(resolveWorktreeTarget([wt], "feat/foo")?.path, "/repo/.worktrees/foo");
    assert.equal(resolveWorktreeTarget([wt], "missing"), null);
  });
});

describe("project cwd autocomplete (#1845)", () => {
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
});

describe("response formatters (#1843)", () => {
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
