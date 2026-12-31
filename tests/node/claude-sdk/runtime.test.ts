/** The download of the Claude Agent SDK. npm is a stand-in that writes tiny packages. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { registerHooks } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type RunNpm, SDK_PACKAGES, SdkRuntime } from "../../../extensions/claude-sdk/runtime.js";
import { useMemoryFileSystem } from "../helpers/memory-file-system.js";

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

  it("removes only copies that were not used for a week", async () => {
    const root = makeTempDir("claude-runtime-");
    for (const name of ["old", "recent"]) fs.mkdirSync(path.join(root, name));
    fs.utimesSync(path.join(root, "old"), 0, 0);
    await new SdkRuntime(root, fakeNpm().run).load();
    assert.deepEqual([fs.existsSync(path.join(root, "old")), fs.existsSync(path.join(root, "recent"))], [false, true]);
  });
});
