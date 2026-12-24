import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { childEnvironment, findClaude, parseLoginStatus, readLoginStatus } from "../../../packages/pi-claude-sdk/environment.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

function writeScript(dir: string, name: string, body = "exit 0", mode = 0o755): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode });
  return file;
}

describe("childEnvironment", () => {
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_VERTEX", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]) {
    it(`leaves out ${name}`, () => {
      assert.equal(name in childEnvironment({ [name]: "x" }), false);
    });
  }

  for (const name of ["PATH", "HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "HTTPS_PROXY"]) {
    it(`keeps ${name}`, () => {
      assert.equal(childEnvironment({ [name]: "x" })[name], "x");
    });
  }

  it("turns off Claude's own compaction", () => {
    assert.equal(childEnvironment({}).DISABLE_AUTO_COMPACT, "1");
  });
});

describe("findClaude", () => {
  it("takes the first claude on PATH", () => {
    const [first, second] = [makeTempDir("claude-a-"), makeTempDir("claude-b-")];
    const expected = writeScript(first, "claude");
    writeScript(second, "claude");
    assert.equal(findClaude({ PATH: [first, second].join(path.delimiter) }, "linux"), expected);
  });

  it("skips a file that is not executable", () => {
    const dir = makeTempDir("claude-");
    writeScript(dir, "claude", "", 0o644);
    assert.equal(findClaude({ PATH: dir }, "linux"), undefined);
  });

  it("prefers PI_CLAUDE_SDK_BINARY", () => {
    const dir = makeTempDir("claude-");
    writeScript(dir, "claude");
    const other = writeScript(dir, "other-claude");
    assert.equal(findClaude({ PATH: dir, PI_CLAUDE_SDK_BINARY: other }, "linux"), other);
  });

  it("does not fall back to PATH when PI_CLAUDE_SDK_BINARY is wrong", () => {
    const dir = makeTempDir("claude-");
    writeScript(dir, "claude");
    assert.equal(findClaude({ PATH: dir, PI_CLAUDE_SDK_BINARY: path.join(dir, "missing") }, "linux"), undefined);
  });

  it("finds nothing without PATH", () => {
    assert.equal(findClaude({}, "linux"), undefined);
  });
});

describe("parseLoginStatus", () => {
  const status = (fields: object) => parseLoginStatus(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", ...fields }));

  it("accepts a plan login", () => {
    assert.deepEqual(status({ subscriptionType: "pro" }), { ok: true, plan: "pro" });
  });

  it("accepts a long-lived plan token", () => {
    assert.equal(status({ authMethod: "oauth_token" }).ok, true);
  });

  for (const [name, fields] of [
    ["logged-out", { loggedIn: false }],
    ["API key", { authMethod: "api_key" }],
    ["Vertex", { apiProvider: "vertex" }],
  ] as const) {
    it(`refuses a ${name} status`, () => {
      assert.equal(status(fields).ok, false);
    });
  }

  it("refuses output that is not JSON", () => {
    assert.equal(parseLoginStatus("Not logged in").ok, false);
  });
});

describe("readLoginStatus", () => {
  it("reads the status a logged-out claude prints before it exits with 1", async () => {
    const binary = writeScript(makeTempDir("claude-"), "claude", `echo '{"loggedIn":false}'; exit 1`);
    assert.deepEqual(await readLoginStatus(binary, {}), { ok: false, reason: "not logged in" });
  });

  it("reports a binary that cannot run", async () => {
    const missing = path.join(makeTempDir("claude-"), "claude");
    assert.equal((await readLoginStatus(missing, {})).ok, false);
  });
});
