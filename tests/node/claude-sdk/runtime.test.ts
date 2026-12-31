/** The download of the Claude Agent SDK. npm is a stand-in that writes tiny packages. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { registerHooks } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hasStandalonePackage, loginMarker } from "../../../extensions/claude-sdk/environment.js";
import { createLogger } from "../../../extensions/shared/logger.js";
import { type ChatModelConfig, createModelCache } from "../../../extensions/shared/plan-provider.js";
import { type RunNpm, SDK_PACKAGES, SdkRuntime } from "../../../extensions/claude-sdk/runtime.js";
import { useMemoryFileSystem } from "../helpers/memory-file-system.js";
import manifest from "../../../package.json" with { type: "json" };

useMemoryFileSystem();

const makeTempDir = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** Node loads modules without `fs`, so the downloaded ones are handed to it. */
const DOWNLOADED = pathToFileURL(path.join(os.tmpdir(), "claude-runtime-")).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(DOWNLOADED)) return { url: specifier, shortCircuit: true };
    if (!context.parentURL?.startsWith(DOWNLOADED)) return next(specifier, context);
    const found = path.join(path.dirname(fileURLToPath(context.parentURL)), "node_modules", specifier);
    return { url: pathToFileURL(fs.statSync(found).isDirectory() ? path.join(found, "index.js") : found).href, shortCircuit: true };
  },
  load(url, context, next) {
    if (!url.startsWith(DOWNLOADED)) return next(url, context);
    return { format: "module", source: fs.readFileSync(fileURLToPath(url), "utf8"), shortCircuit: true };
  },
});

const MODULES: Record<string, [string, string]> = {
  "@anthropic-ai/claude-agent-sdk": ["index.js", "export const query = 'query';"],
  "@modelcontextprotocol/sdk/server": ["mcp.js", "export const McpServer = 'server';"],
  "@modelcontextprotocol/sdk": ["types.js", "export const CallToolRequestSchema = 1, ListToolsRequestSchema = 2;"],
};

function fakeNpm() {
  const calls: Array<{ args: string[]; manifest: any }> = [];
  const run: RunNpm = async (args, cwd) => {
    calls.push({ args, manifest: JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")) });
    for (const [name, [file, source]] of Object.entries(MODULES)) {
      const dir = path.join(cwd, "node_modules", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, file), source);
    }
  };
  return { calls, run };
}

describe("SDK download", () => {
  it("installs the exact versions without the SDK's own claude", async () => {
    const npm = fakeNpm();
    await new SdkRuntime(makeTempDir("claude-runtime-"), npm.run).load();
    assert.deepEqual(npm.calls[0]!.manifest.dependencies, SDK_PACKAGES);
    assert.ok(npm.calls[0]!.args.includes("--omit=optional"));
  });

  it("pins the versions of the dev dependencies", () => {
    const devDependencies: Record<string, string> = manifest.devDependencies;
    for (const [name, version] of Object.entries(SDK_PACKAGES)) assert.equal(devDependencies[name], version, name);
  });

  it("reuses the copy at the next start", async () => {
    const root = makeTempDir("claude-runtime-");
    const npm = fakeNpm();
    const runtime = new SdkRuntime(root, npm.run);
    await Promise.all([runtime.load(), runtime.load()]);
    const next = new SdkRuntime(root, npm.run);
    assert.equal(next.installed(), true);
    assert.equal((await next.load()).query as unknown, "query");
    assert.equal(npm.calls.length, 1);
  });

  it("works when two Pi processes download at the same time", async () => {
    const root = makeTempDir("claude-runtime-");
    const loaded = await Promise.all([1, 2].map(() => new SdkRuntime(root, fakeNpm().run).load()));
    assert.equal(loaded.length, 2);
    assert.equal(fs.readdirSync(root).length, 1, "no partial copy is left");
  });

  it("leaves nothing behind after a failed download", async () => {
    const root = makeTempDir("claude-runtime-");
    await assert.rejects(new SdkRuntime(root, async () => { throw new Error("offline"); }).load(), /offline/);
    assert.deepEqual(fs.readdirSync(root), []);
  });

  it("tries again after a failed download", async () => {
    const npm = fakeNpm();
    let offline = true;
    const runtime = new SdkRuntime(makeTempDir("claude-runtime-"), async (args, cwd) => {
      if (offline) throw new Error("offline");
      await npm.run(args, cwd);
    });
    await assert.rejects(runtime.load(), /offline/);
    offline = false;
    assert.equal((await runtime.load()).query as unknown, "query");
  });

  it("marks an old copy as used when it is loaded", async () => {
    const root = makeTempDir("claude-runtime-");
    await new SdkRuntime(root, fakeNpm().run).load();
    const copy = path.join(root, fs.readdirSync(root)[0]!);
    fs.utimesSync(copy, 0, 0);
    await new SdkRuntime(root, fakeNpm().run).load();
    assert.ok(fs.statSync(copy).mtimeMs > 0);
  });

  it("removes only copies that were not used for a week", async () => {
    const root = makeTempDir("claude-runtime-");
    for (const name of ["old", "recent"]) fs.mkdirSync(path.join(root, name));
    fs.utimesSync(path.join(root, "old"), 0, 0);
    await new SdkRuntime(root, fakeNpm().run).load();
    assert.deepEqual([fs.existsSync(path.join(root, "old")), fs.existsSync(path.join(root, "recent"))], [false, true]);
  });
});

describe("model cache", () => {
  it("returns what was written until it is cleared", () => {
    const cache = createModelCache(path.join(makeTempDir("claude-cache-"), "sub", "models.json"), createLogger("claude-sdk"));
    const models = [{ id: "claude-haiku-5-5" }] as ChatModelConfig[];
    assert.deepEqual(cache.read(), []);
    cache.write(models);
    assert.deepEqual(cache.read(), models);
    cache.clear();
    assert.deepEqual(cache.read(), []);
  });

  it("ignores a damaged file", () => {
    const file = path.join(makeTempDir("claude-cache-"), "models.json");
    for (const text of ["{", "{}", "[null]"]) {
      fs.writeFileSync(file, text);
      assert.deepEqual(createModelCache(file, createLogger("claude-sdk")).read(), [], text);
    }
  });
});

describe("loginMarker", () => {
  for (const file of [".claude/.credentials.json", ".claude.json"]) {
    it(`changes when claude writes ${file}`, () => {
      const home = makeTempDir("claude-login-");
      const before = loginMarker({}, home);
      fs.mkdirSync(path.join(home, ".claude"));
      fs.writeFileSync(path.join(home, file), "{}");
      assert.notEqual(loginMarker({}, home), before);
    });
  }
});

describe("hasStandalonePackage", () => {
  for (const [packages, expected] of [
    [["npm:@myk-org/pi-claude-sdk"], true],
    [[{ source: "npm:@myk-org/pi-claude-sdk@0.1.0" }], true],
    [["npm:pi-orchestrator-config"], false],
  ] as const) {
    it(`is ${expected} for ${JSON.stringify(packages)}`, () => {
      const dir = makeTempDir("claude-standalone-");
      fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ packages }));
      assert.equal(hasStandalonePackage(dir), expected);
    });
  }
});
