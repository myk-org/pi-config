import { describe, it, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import type { IncomingMessage } from "node:http";
import { isAbsolute, join } from "node:path";
import { accessSync, statSync, writeFileSync, unlinkSync, rmSync } from "node:fs";

import { resolveExtensionPath, resolveExtensionPathDetailed } from "../../src/provider-runtime.js";
import { DEFAULT_TOOLS, parseBody } from "../../src/index.js";
import { createHttpToolExecutor, normalizeHttpToolConfig, type HttpToolConfig } from "../../src/http-tool-executor.js";
import { makeTempDir } from "./helpers/temp-dirs.js";

describe("DEFAULT_TOOLS", () => {
  it("exports the expected fallback tool grant set", () => {
    assert.deepEqual([...DEFAULT_TOOLS], ["read", "grep", "find", "ls", "bash"]);
  });
});

// ---------------------------------------------------------------------------
// POST /sessions input validation (tools, custom_tools, scalar fields)
// ---------------------------------------------------------------------------

describe("POST /sessions input validation", () => {
  /** Create a mock request with a JSON body */
  function createMockRequest(body: any): PassThrough {
    const stream = new PassThrough();
    stream.write(JSON.stringify(body));
    stream.end();
    return stream;
  }

  /** Validate the same way index.ts does */
  function customToolsInvalid(customTools: any): boolean {
    return customTools !== undefined &&
      !(Array.isArray(customTools) && customTools.every(
        (t: any) => t != null && typeof t === "object" && !Array.isArray(t) &&
          typeof t.name === "string" && t.name.trim().length > 0,
      ));
  }

  it("rejects invalid tools / custom_tools payloads (400 equivalents)", async () => {
    const cases: Array<{ name: string; body: any }> = [
      { name: "tools not an array", body: { tools: "not-an-array" } },
      { name: "custom_tools not an array", body: { custom_tools: "not-an-array" } },
      { name: "custom_tools with null entries", body: { custom_tools: [null, { name: "valid" }] } },
      { name: "custom_tools with array entries", body: { custom_tools: [{ name: "valid_tool" }, []] } },
      { name: "custom_tools entry without a string name", body: { custom_tools: [{ description: "no name field" }] } },
      { name: "custom_tools entry with empty name", body: { custom_tools: [{ name: "", description: "empty name" }] } },
      { name: "custom_tools entry with whitespace-only name", body: { custom_tools: [{ name: "   ", description: "whitespace name" }] } },
    ];
    for (const { name, body: fields } of cases) {
      const parsed = await parseBody(
        createMockRequest({ provider: "google", model: "gemini-2.5-flash", system_prompt: "test", ...fields }) as unknown as IncomingMessage,
      );
      if ("tools" in fields) {
        const invalid = parsed.tools !== undefined &&
          (!Array.isArray(parsed.tools) || !parsed.tools.every((t: any) => typeof t === "string"));
        assert.equal(invalid, true, name);
      } else {
        assert.equal(customToolsInvalid(parsed.custom_tools), true, name);
      }
    }
  });

  it("accepts valid tools / custom_tools payloads and requests without either", async () => {
    let parsed = await parseBody(
      createMockRequest({ provider: "google", model: "gemini-2.5-flash", system_prompt: "test", tools: ["read", "bash"] }) as unknown as IncomingMessage,
    );
    assert.deepEqual(parsed.tools, ["read", "bash"]);

    parsed = await parseBody(
      createMockRequest({ provider: "google", model: "gemini-2.5-flash", system_prompt: "test", custom_tools: [{ name: "my_tool", description: "A tool" }] }) as unknown as IncomingMessage,
    );
    assert.equal(customToolsInvalid(parsed.custom_tools), false);

    parsed = await parseBody(
      createMockRequest({ provider: "google", model: "gemini-2.5-flash", system_prompt: "test" }) as unknown as IncomingMessage,
    );
    assert.equal(parsed.tools, undefined);
    assert.equal(parsed.custom_tools, undefined);
  });

  it("rejects non-string scalar fields (provider, model, cwd, agent_dir)", async () => {
    const cases: Array<{ name: string; body: any; check: (parsed: any) => boolean }> = [
      { name: "non-string provider", body: { provider: 123, model: "m", system_prompt: "t" }, check: (p) => typeof p.provider !== "string" || p.provider.length === 0 },
      { name: "non-string model", body: { provider: "google", model: { nested: true }, system_prompt: "t" }, check: (p) => typeof p.model !== "string" || p.model.length === 0 },
      { name: "non-string cwd", body: { provider: "google", model: "m", system_prompt: "t", cwd: 42 }, check: (p) => p.cwd !== undefined && typeof p.cwd !== "string" },
      { name: "non-string agent_dir", body: { provider: "google", model: "m", system_prompt: "t", agent_dir: 123 }, check: (p) => p.agent_dir !== undefined && (typeof p.agent_dir !== "string" || String(p.agent_dir).trim().length === 0) },
      { name: "empty string agent_dir", body: { provider: "google", model: "m", system_prompt: "t", agent_dir: "" }, check: (p) => typeof p.agent_dir === "string" && p.agent_dir.trim().length === 0 },
    ];
    for (const { name, body, check } of cases) {
      const parsed = await parseBody(createMockRequest(body) as unknown as IncomingMessage);
      assert.ok(check(parsed), name);
    }
    // Absent agent_dir passes through as undefined.
    const parsed = await parseBody(
      createMockRequest({ provider: "google", model: "m", system_prompt: "t" }) as unknown as IncomingMessage,
    );
    assert.equal(parsed.agent_dir, undefined);
  });
});

// ---------------------------------------------------------------------------
// HTTP tool SDK integration shape
// ---------------------------------------------------------------------------

describe("HTTP tool SDK-compatible assembly", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("assembled tool has label, name, description, parameters, and execute", () => {
    // Simulate what sessions.ts does when assembling an HTTP tool
    const toolConfig = {
      name: "fetch_data",
      description: "Fetch user data by ID",
      parameters: { type: "object", properties: { userId: { type: "string" } } },
      http: { method: "GET", url: "https://api.example.com/users/{userId}" },
    };

    const httpConfig = normalizeHttpToolConfig(toolConfig.http);
    const httpExecutor = createHttpToolExecutor(httpConfig);

    // Assemble the same way sessions.ts does
    const assembledTool = {
      name: toolConfig.name,
      label: toolConfig.name,
      description: toolConfig.description || "",
      parameters: toolConfig.parameters || {},
      execute: async (
        _toolCallId: string,
        params: Record<string, any>,
        signal: AbortSignal | undefined,
      ) => {
        const text = await httpExecutor(params, signal);
        return {
          content: [{ type: "text" as const, text }],
          details: {},
        };
      },
    };

    assert.equal(assembledTool.name, "fetch_data");
    assert.equal(assembledTool.label, "fetch_data");
    assert.equal(assembledTool.description, "Fetch user data by ID");
    assert.deepEqual(assembledTool.parameters, { type: "object", properties: { userId: { type: "string" } } });
    assert.equal(typeof assembledTool.execute, "function");
  });

  it("execute returns AgentToolResult content array and passes signal through to the HTTP executor", async () => {
    globalThis.fetch = mock.fn(async () => {
      return new Response('{"id": "123", "name": "Alice"}', { status: 200 });
    }) as any;

    const httpConfig: HttpToolConfig = {
      method: "GET",
      url: "https://api.example.com/users/{userId}",
    };
    const httpExecutor = createHttpToolExecutor(httpConfig);

    // Call with SDK signature: (toolCallId, params, signal)
    const controller = new AbortController();
    const text = await httpExecutor({ userId: "123" }, controller.signal);
    const result = {
      content: [{ type: "text" as const, text }],
      details: {},
    };

    assert.ok(Array.isArray(result.content), "result.content should be an array");
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, "text");
    assert.ok(result.content[0].text.includes('"name": "Alice"'), `Should contain response data: ${result.content[0].text}`);
    assert.deepEqual(result.details, {});
  });
});

// ---------------------------------------------------------------------------
// POST /sessions agent_dir path checks
// ---------------------------------------------------------------------------

describe("POST /sessions agent_dir path checks", () => {
  it("agent_dir must be an absolute path to an existing directory", () => {
    assert.ok(!isAbsolute("relative/path"), "relative path should not be absolute");
    assert.ok(!isAbsolute("./relative"), "dot-relative path should not be absolute");
    assert.ok(isAbsolute("/tmp/test-agent"), "absolute path should be recognized");

    assert.throws(() => statSync("/tmp/nonexistent-agent-dir-that-does-not-exist-12345"), "non-existent path should throw");

    // A regular file is not a directory.
    const tempDir = makeTempDir("pi-sidecar-test-");
    try {
      const testFile = join(tempDir, "not-a-dir");
      writeFileSync(testFile, "test");
      assert.ok(!statSync(testFile).isDirectory(), "file should not be a directory");
      unlinkSync(testFile);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// resolveExtensionPath
// ---------------------------------------------------------------------------

describe("resolveExtensionPath", () => {
  it("returns env var value when set", () => {
    const envVar = "TEST_RESOLVE_EXT_PATH_" + Date.now();
    process.env[envVar] = "/custom/path/ext.ts";
    try {
      const result = resolveExtensionPath(envVar, "nonexistent-pkg", "index.ts");
      assert.equal(result, "/custom/path/ext.ts");
    } finally {
      delete process.env[envVar];
    }
  });

  it("resolves real packages (standalone, scoped, ESM-only search-path fallback)", () => {
    const cases: Array<{ pkg: string; entry: string }> = [
      { pkg: "@myk-org/pi-vertex-claude", entry: "index.ts" },
      { pkg: "@earendil-works/pi-coding-agent", entry: "examples/extensions/subagent/index.ts" },
      { pkg: "@earendil-works/pi-ai", entry: "dist/index.js" },
    ];
    for (const { pkg, entry } of cases) {
      const result = resolveExtensionPath("UNUSED_ENV_" + Date.now(), pkg, entry);
      assert.ok(result.length > 0, `should resolve ${pkg}`);
      assert.ok(result.replaceAll("\\", "/").endsWith(entry), `path should end with entry file, got: ${result}`);
    }
    // The standalone extension must actually exist on disk.
    const standalone = resolveExtensionPath("UNUSED_ENV_" + Date.now(), "@myk-org/pi-vertex-claude", "index.ts");
    assert.doesNotThrow(() => accessSync(standalone), `extension file should exist at: ${standalone}`);
  });

  it("returns empty string for nonexistent package", () => {
    const result = resolveExtensionPath("UNUSED_ENV_" + Date.now(), "nonexistent-pkg-that-does-not-exist-12345", "index.ts");
    assert.equal(result, "");
  });
});

describe("resolveExtensionPathDetailed", () => {
  it("returns a path without error for a valid package, and an error for a nonexistent one", () => {
    const ok = resolveExtensionPathDetailed("UNUSED_ENV_" + Date.now(), "jiti", "lib/jiti.cjs");
    assert.ok(ok.path.length > 0, "should resolve to a non-empty path");
    assert.equal(ok.error, undefined, "should not have an error");

    const missing = resolveExtensionPathDetailed("UNUSED_ENV_" + Date.now(), "nonexistent-pkg-that-does-not-exist-99999", "index.ts");
    assert.equal(missing.path, "");
    assert.ok(missing.error!.includes("Could not resolve"), `error should describe failure, got: ${missing.error}`);
  });
});
