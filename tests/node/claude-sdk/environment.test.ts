import assert from "node:assert/strict";
import childProcess, { execFile } from "node:child_process";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { childEnvironment, findClaude, parseLoginStatus, readLoginStatus } from "../../../extensions/claude-sdk/environment.js";
import { useMemoryFileSystem } from "../helpers/memory-file-system.js";

useMemoryFileSystem();

const makeTempDir = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeProgram(dir: string, name: string, mode = 0o755): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "", { mode });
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
    const expected = writeProgram(first, "claude");
    writeProgram(second, "claude");
    assert.equal(findClaude({ PATH: [first, second].join(path.delimiter) }), expected);
  });

  it("skips a file that is not executable", () => {
    const dir = makeTempDir("claude-");
    writeProgram(dir, "claude", 0o644);
    assert.equal(findClaude({ PATH: dir }), undefined);
  });

  it("prefers PI_CLAUDE_SDK_BINARY", () => {
    const dir = makeTempDir("claude-");
    writeProgram(dir, "claude");
    const other = writeProgram(dir, "other-claude");
    assert.equal(findClaude({ PATH: dir, PI_CLAUDE_SDK_BINARY: other }), other);
  });

  it("does not fall back to PATH when PI_CLAUDE_SDK_BINARY is wrong", () => {
    const dir = makeTempDir("claude-");
    writeProgram(dir, "claude");
    assert.equal(findClaude({ PATH: dir, PI_CLAUDE_SDK_BINARY: path.join(dir, "missing") }), undefined);
  });

  it("finds nothing without PATH", () => {
    assert.equal(findClaude({}), undefined);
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
  /** `claude` ends with this error of Node and this output. */
  function claudeFails(t: any, code: number | string, stdout: string): void {
    t.mock.method(childProcess, "execFile", (binary: string, args: string[], _options: object, done: (error: Error, stdout: string) => void) => {
      assert.deepEqual([binary, ...args], ["/fake/claude", "auth", "status", "--json"]);
      done(Object.assign(new Error("Command failed"), { code }), stdout);
    });
    syncBuiltinESMExports();
  }

  it("reads the status a logged-out claude prints before it exits with 1", async (t) => {
    claudeFails(t, 1, '{"loggedIn":false}\n');
    assert.deepEqual(await readLoginStatus("/fake/claude", {}), { ok: false, reason: "not logged in" });
  });

  it("reports a binary that cannot run", async (t) => {
    claudeFails(t, "ENOENT", "");
    assert.equal((await readLoginStatus("/fake/claude", {})).ok, false);
  });

  it("does not leave its fake program to the next test", () => {
    assert.throws(() => execFile("/fake/claude"), /ENOENT/);
  });
});
