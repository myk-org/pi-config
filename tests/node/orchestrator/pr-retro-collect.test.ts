import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  LARGE_OUTPUT_THRESHOLD_BYTES,
  encodeSessionDirPrefix,
  parseCliArgs,
  scanSessionLogs,
} from "../../../scripts/pr-retro-collect.mjs";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("pr-retro-collect command line", () => {
  it("leaves the sessions folder unset, so the collector's own default applies", () => {
    // null would skip the default and the command would silently read no session at all.
    assert.equal(parseCliArgs(["--pr", "1"]).sessionsDir, undefined);
  });
});

describe("pr-retro-collect oversized session tailing", () => {
  it("tails oversized session JSONL files instead of skipping them", () => {
    const repoRoot = makeTempDir("pi-retro-repo-");
    const sessionsDir = makeTempDir("pi-retro-sessions-");
    const projectSessionDir = path.join(sessionsDir, `${encodeSessionDirPrefix(repoRoot)}--`);
    fs.mkdirSync(projectSessionDir, { recursive: true });

    const header = JSON.stringify({ type: "session", cwd: repoRoot });
    const fillerLine = JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "x".repeat(400) }],
      },
    });
    const repeatedToolLines = [1, 2, 3].map(() =>
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", name: "bash", arguments: { command: "./scripts/noisy-check.sh" } },
          ],
        },
      }),
    );
    const largeToolResult = JSON.stringify({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text: `PR #999 output ${"A".repeat(LARGE_OUTPUT_THRESHOLD_BYTES + 200)}` }],
      },
    });

    // Total file exceeds maxSessionBytes (8 KB in test) so tailing must kick in.
    const lines = [
      header,
      ...Array.from({ length: 40 }, () => fillerLine),
      ...repeatedToolLines,
      largeToolResult,
    ];
    const sessionFile = path.join(projectSessionDir, "long-session.jsonl");
    fs.writeFileSync(sessionFile, lines.join("\n") + "\n", "utf-8");

    const stats = scanSessionLogs({
      sessionsDir,
      repoRoot,
      prNumber: 999,
      maxSessionBytes: 8 * 1024,
    });

    assert.equal(stats.sessionsScanned, 1);
    assert.equal(stats.sessionFilesMatched, 1);
    assert.equal(stats.largeOutputCount, 1);
    assert.equal(stats.toolCounts.bash, 3);
    assert.equal(stats.repeatedCommands.length, 1);
    assert.equal(stats.repeatedCommands[0]!.count, 3);
  });

  it("still rejects oversized sessions whose header cwd belongs to a sibling repo", () => {
    const repoRoot = makeTempDir("pi-retro-repo-");
    const siblingRoot = `${repoRoot}-sibling`;
    const sessionsDir = makeTempDir("pi-retro-sessions-");
    const siblingSessionDir = path.join(sessionsDir, `${encodeSessionDirPrefix(siblingRoot)}--`);
    fs.mkdirSync(siblingSessionDir, { recursive: true });

    const header = JSON.stringify({ type: "session", cwd: siblingRoot });
    const fillerLine = JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "y".repeat(400) }],
      },
    });
    const tailMatch = JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "bash", arguments: { command: "echo #999" } }],
      },
    });

    const sessionFile = path.join(siblingSessionDir, "sibling-session.jsonl");
    fs.writeFileSync(
      sessionFile,
      [header, ...Array.from({ length: 40 }, () => fillerLine), tailMatch].join("\n") + "\n",
      "utf-8",
    );

    const stats = scanSessionLogs({
      sessionsDir,
      repoRoot,
      prNumber: 999,
      maxSessionBytes: 4 * 1024,
    });

    assert.equal(stats.sessionsScanned, 0);
    assert.equal(stats.sessionFilesMatched, 0);
  });

  it("attributes oversized sessions when PR mention appears only before the tail window", () => {
    const repoRoot = makeTempDir("pi-retro-repo-");
    const sessionsDir = makeTempDir("pi-retro-sessions-");
    const projectSessionDir = path.join(sessionsDir, `${encodeSessionDirPrefix(repoRoot)}--`);
    fs.mkdirSync(projectSessionDir, { recursive: true });

    const header = JSON.stringify({ type: "session", cwd: repoRoot });
    const earlyPrMention = JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "Please review PR #4242 before wrapping up" }],
      },
    });
    const fillerLine = JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "z".repeat(400) }],
      },
    });
    const tailToolCall = JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "bash", arguments: { command: "npm test" } }],
      },
    });

    const sessionFile = path.join(projectSessionDir, "early-mention.jsonl");
    fs.writeFileSync(
      sessionFile,
      [header, earlyPrMention, ...Array.from({ length: 40 }, () => fillerLine), tailToolCall].join("\n") + "\n",
      "utf-8",
    );

    const stats = scanSessionLogs({
      sessionsDir,
      repoRoot,
      prNumber: 4242,
      maxSessionBytes: 4 * 1024,
    });

    assert.equal(stats.sessionsScanned, 1);
    assert.equal(stats.sessionFilesMatched, 1);
    assert.equal(stats.toolCounts.bash, 1);
  });
});
