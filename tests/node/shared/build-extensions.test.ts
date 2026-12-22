import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildExtensions } from "../../../scripts/build-extensions.mjs";
import { resolveUiSourceDir } from "../../../extensions/shared/daemon-manager.js";
import { resolveAsyncRunnerPath } from "../../../extensions/orchestrator/async-agents.js";
import { PI_CONFIG_RUNTIME_DIRS } from "../../../extensions/shared/rex-remote.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withIsolatedHome } from "../helpers/isolated-env.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

interface BuildExtensionsOptions {
  repoRoot?: string;
  outDir?: string;
}

interface BuildExtensionsResult {
  outDir: string;
  extensions: string[];
  compiledCount: number;
  scriptCount: number;
  helperCount: number;
  durationMs: number;
}

// scripts/build-extensions.mjs is untyped JS (`outDir` has no default value so TS omits it from inferred options).
const runBuildExtensions = buildExtensions as (
  options?: BuildExtensionsOptions,
) => Promise<BuildExtensionsResult>;

const EXPECTED_EXTENSIONS = [
  "coms",
  "openai-compatible-discovery",
  "orchestrator",
  "pidash",
  "pidiff",
  "pitasks",
  "providers",
  "reload-flag",
  "statuspage",
  "ws-hub",
] as const;

const EXPECTED_RUNTIME_HELPERS = [
  "shared/logger-core.mjs",
  "shared/install-logger.mjs",
  "shared/pi-agent-dir-parser.mjs",
  "shared/secret-patterns.mjs",
  "shared/podman-peer-spec.cjs",
] as const;

const EXPECTED_TRANSITIVE_SCRIPTS = [
  "_scripts/serve-ui.js",
  "_scripts/pidash-session-state.js",
] as const;

const EXCLUDED_UI_TREES = [
  "pidash/pidash-ui",
  "pidiff/pidiff-ui",
  "shared/ui",
] as const;

interface StubExtensionApi {
  commands: string[];
  tools: string[];
  flags: string[];
  shortcuts: string[];
  handlers: Map<string, Array<(...args: unknown[]) => unknown>>;
  eventListeners: Map<string, Array<(...args: unknown[]) => unknown>>;
  emittedEvents: Array<{ event: string; payload: unknown }>;
  api: Record<string, unknown>;
}

function createStubExtensionApi(): StubExtensionApi {
  const commands: string[] = [];
  const tools: string[] = [];
  const flags: string[] = [];
  const shortcuts: string[] = [];
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const emittedEvents: Array<{ event: string; payload: unknown }> = [];

  const api: Record<string, unknown> = {
    registerCommand(name: string) {
      commands.push(name);
    },
    registerTool(def: { name?: string }) {
      if (typeof def?.name === "string") tools.push(def.name);
    },
    registerFlag(name: string) {
      flags.push(name);
    },
    registerShortcut(key: string) {
      shortcuts.push(key);
    },
    on(event: string, handler: (...args: unknown[]) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    events: {
      on(event: string, listener: (...args: unknown[]) => unknown) {
        const list = eventListeners.get(event) ?? [];
        list.push(listener);
        eventListeners.set(event, list);
        return () => {
          const current = eventListeners.get(event);
          if (!current) return;
          const idx = current.indexOf(listener);
          if (idx >= 0) current.splice(idx, 1);
        };
      },
      off(event: string, listener: (...args: unknown[]) => unknown) {
        const current = eventListeners.get(event);
        if (!current) return;
        const idx = current.indexOf(listener);
        if (idx >= 0) current.splice(idx, 1);
      },
      emit(event: string, payload?: unknown) {
        emittedEvents.push({ event, payload });
      },
    },
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    registerMarkdownTransformer() {},
    registerProvider() {},
    unregisterProvider() {},
    getFlag() {
      return undefined;
    },
    getCommands() {
      return [];
    },
    getAllTools() {
      return [];
    },
    getActiveTools() {
      return [];
    },
    setActiveTools() {},
    getThinkingLevel() {
      return "off";
    },
    setThinkingLevel() {},
    setModel() {
      return Promise.resolve(false);
    },
    sendMessage() {},
    sendUserMessage() {},
    appendEntry() {},
    exec() {
      return Promise.resolve({ stdout: "", stderr: "", code: 0, killed: false });
    },
  };

  return { commands, tools, flags, shortcuts, handlers, eventListeners, emittedEvents, api };
}

function writeTextFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function stageRepoRuntimeSiblings(stageRoot: string): void {
  fs.copyFileSync(path.join(REPO_ROOT, "package.json"), path.join(stageRoot, "package.json"));
  fs.copyFileSync(path.join(REPO_ROOT, "settings-keys.json"), path.join(stageRoot, "settings-keys.json"));
  for (const dirName of ["node_modules", "scripts", "agents", "rules"] as const) {
    fs.symlinkSync(path.join(REPO_ROOT, dirName), path.join(stageRoot, dirName), "dir");
  }
}

describe("buildExtensions — real repo build into isolated temp dir (#2042)", () => {
  let stageRoot: string;
  let outDir: string;
  let buildResult: BuildExtensionsResult;

  before(async () => {
    stageRoot = makeTempDir("ext-dist-");
    stageRepoRuntimeSiblings(stageRoot);
    outDir = path.join(stageRoot, "extensions-dist");
    buildResult = await runBuildExtensions({ repoRoot: REPO_ROOT, outDir });
  });

  it("emits package.json with type module and index.mjs importing all 10 extensions in alphabetical order", () => {
    assert.equal(buildResult.outDir, outDir);
    assert.deepEqual(buildResult.extensions, [...EXPECTED_EXTENSIONS]);
    assert.ok(buildResult.compiledCount > EXPECTED_EXTENSIONS.length);
    assert.ok(buildResult.scriptCount >= EXPECTED_TRANSITIVE_SCRIPTS.length);
    assert.ok(buildResult.helperCount >= EXPECTED_RUNTIME_HELPERS.length);

    const pkg = JSON.parse(fs.readFileSync(path.join(outDir, "package.json"), "utf8")) as { type?: string };
    assert.deepEqual(pkg, { type: "module" });

    const indexPath = path.join(outDir, "index.mjs");
    assert.ok(fs.existsSync(indexPath), "outDir/index.mjs must exist");
    const indexSrc = fs.readFileSync(indexPath, "utf8");
    const importedOrder = Array.from(
      indexSrc.matchAll(/^import\s+ext\d+\s+from\s+"\.\/([^/]+)\/index\.js";$/gm),
      (m) => m[1],
    );
    assert.deepEqual(importedOrder, [...EXPECTED_EXTENSIONS]);
  });

  it("emits all 10 entrypoints, copies runtime helpers, compiles transitive scripts, and excludes UI trees", () => {
    for (const ext of EXPECTED_EXTENSIONS) {
      assert.ok(
        fs.existsSync(path.join(outDir, ext, "index.js")),
        `missing compiled entrypoint ${ext}/index.js`,
      );
    }
    for (const helperRel of EXPECTED_RUNTIME_HELPERS) {
      assert.ok(
        fs.existsSync(path.join(outDir, helperRel)),
        `missing copied runtime helper ${helperRel}`,
      );
    }
    for (const scriptRel of EXPECTED_TRANSITIVE_SCRIPTS) {
      assert.ok(
        fs.existsSync(path.join(outDir, scriptRel)),
        `missing transitively compiled script ${scriptRel}`,
      );
    }
    for (const excludedRel of EXCLUDED_UI_TREES) {
      assert.equal(
        fs.existsSync(path.join(outDir, excludedRel)),
        false,
        `UI source tree must be excluded from extensions-dist: ${excludedRel}`,
      );
    }
  });

  it("loads outDir/index.mjs via native Node ESM and registers extension commands and tools with a stub ExtensionAPI", async () => {
    const fakeHome = makeTempDir("ext-dist-home-");
    const fakePiPkgDir = path.join(fakeHome, "fake-pi-pkg");
    writeTextFile(
      path.join(fakePiPkgDir, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "99.0.0" }),
    );
    const restoreHome = withIsolatedHome(fakeHome);

    const savedEnv = new Map<string, string | undefined>();
    const envOverrides: Record<string, string | undefined> = {
      PI_PACKAGE_DIR: fakePiPkgDir,
      PI_WS_LOCKFILE: path.join(fakeHome, ".pi", "pi-ws-server.lock"),
      PI_SUBAGENT_CHILD: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
      PI_ONESHOT: undefined,
      PI_WS_URL: undefined,
      PI_WS_REMOTE_URL: undefined,
    };
    for (const [key, val] of Object.entries(envOverrides)) {
      savedEnv.set(key, process.env[key]);
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }

    try {
      const indexUrl = `${pathToFileURL(path.join(outDir, "index.mjs")).href}?t=${Date.now()}`;
      const loaded = (await import(indexUrl)) as { default?: unknown };
      const registerAll = loaded.default;
      assert.equal(typeof registerAll, "function", "index.mjs must export a default function");
      if (typeof registerAll !== "function") {
        assert.fail("index.mjs must export a default function");
      }
      assert.equal(
        registerAll.constructor.name,
        "AsyncFunction",
        "index.mjs default export must be an async function",
      );

      const stub = createStubExtensionApi();
      await (registerAll as (pi: Record<string, unknown>) => Promise<void>)(stub.api);

      assert.ok(stub.commands.length > 0, "expected extensions to register slash commands");
      assert.ok(stub.tools.length > 0, "expected extensions to register tools");
      assert.ok(stub.handlers.size > 0, "expected extensions to register lifecycle event handlers");
      for (const expectedCmd of ["coms", "pidash", "pidiff", "tasks", "statuspage", "pi-ws"]) {
        assert.ok(
          stub.commands.includes(expectedCmd),
          `expected command "${expectedCmd}" to be registered (got: ${stub.commands.join(", ")})`,
        );
      }
      for (const expectedTool of ["subagent", "ask_user", "daemon_manage"]) {
        assert.ok(
          stub.tools.includes(expectedTool),
          `expected tool "${expectedTool}" to be registered (got: ${stub.tools.join(", ")})`,
        );
      }
    } finally {
      for (const [key, prev] of savedEnv) {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
      restoreHome();
    }
  });

  it("resolves package root, settings-keys.json, scripts, and package version cleanly from staged extensions-dist modules", async () => {
    const repoPkg = JSON.parse(fs.readFileSync(path.join(stageRoot, "package.json"), "utf8")) as {
      version: string;
    };
    const repoSettingsKeys = JSON.parse(
      fs.readFileSync(path.join(stageRoot, "settings-keys.json"), "utf8"),
    ) as Record<string, unknown>;

    const [podmanMod, settingsMod, prRetroMod, statuspageMod, sessionValMod] = await Promise.all([
      import(pathToFileURL(path.join(outDir, "shared", "podman-image-target.js")).href) as Promise<{
        resolvePackageRoot: () => string;
      }>,
      import(pathToFileURL(path.join(outDir, "orchestrator", "project-settings.js")).href) as Promise<{
        SETTINGS_KEYS: Record<string, unknown>;
      }>,
      import(pathToFileURL(path.join(outDir, "orchestrator", "pr-retro.js")).href) as Promise<{
        COLLECTOR_SCRIPT_PATH: string;
      }>,
      import(pathToFileURL(path.join(outDir, "statuspage", "statuspage.js")).href) as Promise<{
        resolveStatuspageServerScript: () => string;
      }>,
      import(pathToFileURL(path.join(outDir, "orchestrator", "session-validation.js")).href) as Promise<{
        findPackageVersion: () => string | null;
      }>,
    ]);

    assert.equal(podmanMod.resolvePackageRoot(), stageRoot);

    assert.deepEqual(
      Object.keys(settingsMod.SETTINGS_KEYS).sort(),
      Object.keys(repoSettingsKeys).sort(),
    );

    const expectedPrRetroCollector = path.join(stageRoot, "scripts", "pr-retro-collect.mjs");
    assert.equal(prRetroMod.COLLECTOR_SCRIPT_PATH, expectedPrRetroCollector);
    assert.ok(fs.existsSync(prRetroMod.COLLECTOR_SCRIPT_PATH));

    const expectedStatuspageServer = path.join(stageRoot, "scripts", "statuspage", "statuspage_server.py");
    assert.equal(statuspageMod.resolveStatuspageServerScript(), expectedStatuspageServer);
    assert.ok(fs.existsSync(expectedStatuspageServer));

    // Confirm extensions-dist/package.json (which only has {"type":"module"}) is skipped in favor of <stageRoot>/package.json.
    assert.ok(fs.existsSync(path.join(outDir, "package.json")));
    assert.equal(sessionValMod.findPackageVersion(), repoPkg.version);
  });
});

describe("extensions/ vs extensions-dist/ relative-path parity (#2042)", () => {
  it("resolveUiSourceDir returns identical UI source dirs from extensions/ and extensions-dist/", () => {
    const fakeRoot = makeTempDir("ui-parity-");
    const cases = [
      ["pidash", "pidash-ui"],
      ["pidiff", "pidiff-ui"],
    ] as const;

    for (const [extName, uiDirName] of cases) {
      const uiSourceDir = path.join(fakeRoot, "extensions", extName, uiDirName);
      fs.mkdirSync(uiSourceDir, { recursive: true });
      fs.mkdirSync(path.join(fakeRoot, "extensions-dist", extName), { recursive: true });

      const fromSourceUrl = pathToFileURL(path.join(fakeRoot, "extensions", extName, `${extName}.ts`)).href;
      const fromDistUrl = pathToFileURL(path.join(fakeRoot, "extensions-dist", extName, `${extName}.js`)).href;

      assert.equal(resolveUiSourceDir(fromSourceUrl, uiDirName), uiSourceDir);
      assert.equal(resolveUiSourceDir(fromDistUrl, uiDirName), uiSourceDir);
    }
  });

  it("resolveAsyncRunnerPath prefers compiled async-runner.js and falls back to async-runner.ts", () => {
    const cases = [
      { label: "js-only (precompiled)", files: ["async-runner.js"], expected: "async-runner.js" },
      { label: "both js and ts", files: ["async-runner.js", "async-runner.ts"], expected: "async-runner.js" },
      { label: "ts-only (source checkout)", files: ["async-runner.ts"], expected: "async-runner.ts" },
    ] as const;

    for (const tc of cases) {
      const dir = makeTempDir("async-runner-");
      for (const file of tc.files) {
        writeTextFile(path.join(dir, file), "// fixture\n");
      }
      assert.equal(
        resolveAsyncRunnerPath(dir),
        path.join(dir, tc.expected),
        `case: ${tc.label}`,
      );
    }
  });

  it("PI_CONFIG_RUNTIME_DIRS includes extensions-dist", () => {
    assert.ok(
      (PI_CONFIG_RUNTIME_DIRS as readonly string[]).includes("extensions-dist"),
      "PI_CONFIG_RUNTIME_DIRS must include \"extensions-dist\"",
    );
  });
});

describe("buildExtensions — synthetic mini-repo fixtures (#2042)", () => {
  it("rewrites .ts imports to .js, compiles transitive scripts into _scripts/, and executes generated index.mjs", async () => {
    const miniRepo = makeTempDir("mini-repo-");
    const outDir = path.join(miniRepo, "extensions-dist");

    writeTextFile(
      path.join(miniRepo, "extensions", "shared", "tag.mjs"),
      'export const TAG = "helper-mjs";\n',
    );
    writeTextFile(
      path.join(miniRepo, "extensions", "shared", "format.ts"),
      [
        'import { TAG } from "./tag.mjs";',
        "export function formatLabel(name: string): string {",
        "  return `${name}:${TAG}`;",
        "}",
        "",
      ].join("\n"),
    );
    writeTextFile(
      path.join(miniRepo, "scripts", "nested-dep.ts"),
      'export const SCRIPT_SUFFIX = "from-script";\n',
    );
    writeTextFile(
      path.join(miniRepo, "scripts", "bridge.ts"),
      [
        'import { formatLabel } from "../extensions/shared/format.ts";',
        'import { SCRIPT_SUFFIX } from "./nested-dep.ts";',
        "export function buildBanner(name: string): string {",
        "  return `${formatLabel(name)}:${SCRIPT_SUFFIX}`;",
        "}",
        "",
      ].join("\n"),
    );
    writeTextFile(
      path.join(miniRepo, "extensions", "beta", "index.ts"),
      [
        'import { buildBanner } from "../../scripts/bridge.ts";',
        "export default function registerBeta(pi: { seen: string[] }): void {",
        '  pi.seen.push(buildBanner("beta"));',
        "}",
        "",
      ].join("\n"),
    );
    writeTextFile(
      path.join(miniRepo, "extensions", "alpha", "index.ts"),
      [
        'import { formatLabel } from "../shared/format.ts";',
        "export default function registerAlpha(pi: { seen: string[] }): void {",
        '  pi.seen.push(formatLabel("alpha"));',
        "}",
        "",
      ].join("\n"),
    );

    const result = await runBuildExtensions({ repoRoot: miniRepo, outDir });
    assert.deepEqual(result.extensions, ["alpha", "beta"]);
    assert.equal(result.scriptCount, 2);
    assert.equal(result.helperCount, 1);

    const compiledBeta = fs.readFileSync(path.join(outDir, "beta", "index.js"), "utf8");
    assert.match(compiledBeta, /\.\.\/_scripts\/bridge\.js/);
    const compiledBridge = fs.readFileSync(path.join(outDir, "_scripts", "bridge.js"), "utf8");
    assert.match(compiledBridge, /\.\.\/shared\/format\.js/);
    assert.match(compiledBridge, /\.\/nested-dep\.js/);

    const mod = (await import(pathToFileURL(path.join(outDir, "index.mjs")).href)) as {
      default: (pi: { seen: string[] }) => Promise<void>;
    };
    const pi = { seen: [] as string[] };
    await mod.default(pi);
    assert.deepEqual(pi.seen, ["alpha:helper-mjs", "beta:helper-mjs:from-script"]);
  });

  it("fails loudly on unresolved relative imports or missing entrypoints while preserving pre-existing outDir", async () => {
    const cases = [
      {
        label: "unresolved relative import",
        setup(repoDir: string) {
          writeTextFile(
            path.join(repoDir, "extensions", "broken", "index.ts"),
            'import { ghost } from "./does-not-exist.js";\nexport default function () { return ghost; }\n',
          );
        },
        errorPattern: /unresolved relative specifier/i,
      },
      {
        label: "no <ext>/index.ts entrypoints",
        setup(repoDir: string) {
          writeTextFile(
            path.join(repoDir, "extensions", "shared", "only-helper.ts"),
            "export const value = 1;\n",
          );
        },
        errorPattern: /No extension entrypoints/i,
      },
    ] as const;

    for (const tc of cases) {
      const miniRepo = makeTempDir("mini-fail-");
      const outDir = path.join(miniRepo, "extensions-dist");
      const sentinelPath = path.join(outDir, "sentinel.txt");
      writeTextFile(sentinelPath, "preserve-me\n");
      tc.setup(miniRepo);

      await assert.rejects(
        () => runBuildExtensions({ repoRoot: miniRepo, outDir }),
        tc.errorPattern,
        `expected rejection for case: ${tc.label}`,
      );

      assert.equal(
        fs.readFileSync(sentinelPath, "utf8"),
        "preserve-me\n",
        `pre-existing outDir must be preserved on failure (${tc.label})`,
      );
      const strayDirs = fs
        .readdirSync(miniRepo)
        .filter((name) => name.includes(".staging-") || name.includes(".backup-"));
      assert.deepEqual(strayDirs, [], `no stray staging/backup dirs after failure (${tc.label})`);
    }
  });
});

describe("package.json & .gitignore sync for pre-compiled extensions (#2042)", () => {
  it("declares extensions-dist/ in pi manifest, files, build/prepack scripts, and .gitignore", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      files?: string[];
      scripts?: Record<string, string>;
      pi?: {
        extensions?: string[];
        prompts?: string[];
        skills?: string[];
        changelogPath?: string;
      };
    };

    assert.deepEqual(pkg.pi, {
      changelogPath: "./CHANGELOG.md",
      extensions: ["./extensions-dist/index.mjs"],
      prompts: ["./prompts"],
      skills: ["./skills"],
    });

    assert.ok(Array.isArray(pkg.files) && pkg.files.includes("extensions-dist/"));
    assert.match(pkg.scripts?.["build:extensions"] ?? "", /scripts\/build-extensions\.mjs/);
    assert.match(pkg.scripts?.prepack ?? "", /\bbuild:extensions\b/);
    assert.match(pkg.scripts?.prepack ?? "", /\bbuild:extension-uis\b/);

    const gitignoreLines = fs
      .readFileSync(path.join(REPO_ROOT, ".gitignore"), "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim());
    assert.ok(gitignoreLines.includes("extensions-dist/"), ".gitignore must ignore extensions-dist/");
  });
});
