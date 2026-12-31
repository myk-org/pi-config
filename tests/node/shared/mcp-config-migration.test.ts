/**
 * MCP config migration (#848) — a pre-existing install must end up with its
 * servers where `builtin:mcp` reads them, or MCP silently stops working.
 * Run with: npx tsx --test tests/node/shared/mcp-config-migration.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { migrateMcpConfig, mcpConfigPaths } from "../../../extensions/shared/mcp-config-migration.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

let home: string;
let legacy: string;
let current: string;

const SERVERS = JSON.stringify({ mcpServers: { jira: { command: "npx", args: ["-y", "mcp-jira"] } } });

beforeEach(() => {
  home = makeTempDir("mcp-migrate-");
  ({ legacy, current } = mcpConfigPaths(home));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function writeLegacy(contents = SERVERS): void {
  mkdirSync(join(home, ".pi", "pi-config"), { recursive: true });
  writeFileSync(legacy, contents);
}

describe("migrateMcpConfig", () => {
  it("copies the legacy config so builtin:mcp can find it", () => {
    writeLegacy();
    const written = migrateMcpConfig(home);
    assert.equal(written, current);
    assert.equal(readFileSync(current, "utf8"), SERVERS);
  });

  it("never overwrites an existing ~/.pi/agent/mcp.json", () => {
    writeLegacy();
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    const mine = JSON.stringify({ mcpServers: { searxng: { url: "https://search.internal/mcp" } } });
    writeFileSync(current, mine);

    assert.equal(migrateMcpConfig(home), undefined);
    assert.equal(readFileSync(current, "utf8"), mine, "the user's own config must win");
  });
});
