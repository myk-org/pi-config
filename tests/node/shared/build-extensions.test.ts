import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  VERSION as PI_CODING_AGENT_VERSION,
  discoverAndLoadExtensions,
} from "@earendil-works/pi-coding-agent";
import { buildExtensions, discoverExtensionEntrypoints } from "../../../scripts/build-extensions.mjs";
import { resolveUiSourceDir } from "../../../extensions/shared/daemon-manager.js";
import { resolvePackageRoot } from "../../../extensions/shared/package-root.js";
import { resolveAsyncRunnerPath } from "../../../extensions/orchestrator/async-agents.js";
import { PI_CONFIG_RUNTIME_DIRS } from "../../../extensions/shared/rex-remote.js";
import {
  getPiVersion,
  resetPiVersionCache,
  setLoaderPiVersion,
} from "../../../extensions/shared/pi-version.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withIsolatedHome } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

interface BuildExtensionsOptions {
  repoRoot?: string;
  outDir?: string;
  keepPreviousBuilds?: number;
}

interface BuildExtensionsResult {
  outDir: string;
  buildId: string;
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

/** Every folder with an index.ts, so a new extension needs no change here. */
const EXPECTED_EXTENSIONS = fs
  .readdirSync("extensions")
  .filter((name) => fs.existsSync(path.join("extensions", name, "index.ts")))
  .sort();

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

async function withIsolatedExtensionLoadEnv<T>(
  options: { piPackageDir?: string },
  fn: () => Promise<T>,
): Promise<T> {
  const fakeHome = makeTempDir("ext-dist-home-");
  const restoreHome = withIsolatedHome(fakeHome);

  const savedEnv = new Map<string, string | undefined>();
  const envOverrides: Record<string, string | undefined> = {
    PI_PACKAGE_DIR: options.piPackageDir,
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
    return await fn();
  } finally {
    for (const [key, prev] of savedEnv) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    restoreHome();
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

  it("writes package.json with type module", () => {
    assert.equal(buildResult.outDir, outDir);
    const pkg = JSON.parse(fs.readFileSync(path.join(outDir, "package.json"), "utf8")) as {
      type?: string;
    };
    assert.deepEqual(pkg, { type: "module" });
  });

  it("writes build-id.json with a deterministic 12-hex-char buildId", async () => {
    assert.match(buildResult.buildId, /^[0-9a-f]{12}$/);
    const buildIdDoc = JSON.parse(fs.readFileSync(path.join(outDir, "build-id.json"), "utf8")) as {
      buildId?: string;
    };
    assert.deepEqual(buildIdDoc, { buildId: buildResult.buildId });

    const secondOutDir = path.join(makeTempDir("ext-dist-det-"), "extensions-dist");
    const secondBuild = await runBuildExtensions({ repoRoot: REPO_ROOT, outDir: secondOutDir });
    assert.equal(secondBuild.buildId, buildResult.buildId);
  });

  it("copies runtime .mjs and .cjs helpers into <buildId>/", () => {
    assert.ok(buildResult.helperCount >= EXPECTED_RUNTIME_HELPERS.length);
    for (const helperRel of EXPECTED_RUNTIME_HELPERS) {
      assert.ok(
        fs.existsSync(path.join(outDir, buildResult.buildId, helperRel)),
        `missing copied runtime helper ${buildResult.buildId}/${helperRel}`,
      );
    }
  });

  it("compiles transitive scripts into <buildId>/_scripts/", () => {
    assert.ok(buildResult.scriptCount >= EXPECTED_TRANSITIVE_SCRIPTS.length);
    for (const scriptRel of EXPECTED_TRANSITIVE_SCRIPTS) {
      assert.ok(
        fs.existsSync(path.join(outDir, buildResult.buildId, scriptRel)),
        `missing transitively compiled script ${buildResult.buildId}/${scriptRel}`,
      );
    }
  });

  it("excludes UI source trees from extensions-dist/<buildId>/", () => {
    for (const excludedRel of EXCLUDED_UI_TREES) {
      assert.equal(
        fs.existsSync(path.join(outDir, buildResult.buildId, excludedRel)),
        false,
        `UI source tree must be excluded from extensions-dist/<buildId>: ${excludedRel}`,
      );
    }
  });

  it("registers extensions when index.mjs is loaded via native Node ESM", async () => {
    const fakePiPkgDir = makeTempDir("ext-dist-pi-pkg-");
    writeTextFile(
      path.join(fakePiPkgDir, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "99.0.0" }),
    );

    await withIsolatedExtensionLoadEnv({ piPackageDir: fakePiPkgDir }, async () => {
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
    });
  });

  it("resolves Pi VERSION via PI_CODING_AGENT_VERSION fallback when PI_PACKAGE_DIR is unset", async () => {
    await withIsolatedExtensionLoadEnv({ piPackageDir: undefined }, async () => {
      const piVersionUrl = pathToFileURL(
        path.join(outDir, buildResult.buildId, "shared", "pi-version.js"),
      ).href;
      const piVerMod = (await import(piVersionUrl)) as {
        getPiVersion: () => string | null;
        resetPiVersionCache: () => void;
      };
      try {
        // Reset cached version so this test proves Priority 3 (PI_CODING_AGENT_VERSION -> globalThis symbol)
        // resolves VERSION without relying on PI_PACKAGE_DIR or argv[1].
        piVerMod.resetPiVersionCache();
        assert.equal(
          piVerMod.getPiVersion(),
          null,
          "expected no Pi version before index.mjs bridges PI_CODING_AGENT_VERSION",
        );

        const indexUrl = `${pathToFileURL(path.join(outDir, "index.mjs")).href}?fallback=${Date.now()}`;
        const loaded = (await import(indexUrl)) as {
          default: (pi: Record<string, unknown>) => Promise<void>;
        };
        const stub = createStubExtensionApi();
        await loaded.default(stub.api);

        assert.equal(piVerMod.getPiVersion(), PI_CODING_AGENT_VERSION);
        for (const expectedCmd of ["coms", "pidash", "pidiff", "tasks", "statuspage", "pi-ws"]) {
          assert.ok(
            stub.commands.includes(expectedCmd),
            `expected command "${expectedCmd}" to register under PI_CODING_AGENT_VERSION fallback`,
          );
        }
        for (const expectedTool of ["subagent", "ask_user", "daemon_manage"]) {
          assert.ok(
            stub.tools.includes(expectedTool),
            `expected tool "${expectedTool}" to register under PI_CODING_AGENT_VERSION fallback`,
          );
        }
      } finally {
        piVerMod.resetPiVersionCache();
      }
    });
  });

  it("resolves package root from staged <buildId>/shared/podman-image-target.js", async () => {
    const podmanMod = (await import(
      pathToFileURL(path.join(outDir, buildResult.buildId, "shared", "podman-image-target.js")).href,
    )) as { resolvePackageRoot: () => string };
    assert.equal(podmanMod.resolvePackageRoot(), stageRoot);
  });

  it("resolves package root from staged <buildId>/shared/package-root.js", async () => {
    const pkgRootMod = (await import(
      pathToFileURL(path.join(outDir, buildResult.buildId, "shared", "package-root.js")).href,
    )) as { resolvePackageRoot: () => string };
    assert.equal(pkgRootMod.resolvePackageRoot(), stageRoot);
  });

  it("loads settings-keys.json from staged <buildId>/orchestrator/project-settings.js", async () => {
    const repoSettingsKeys = JSON.parse(
      fs.readFileSync(path.join(stageRoot, "settings-keys.json"), "utf8"),
    ) as Record<string, unknown>;
    const settingsMod = (await import(
      pathToFileURL(path.join(outDir, buildResult.buildId, "orchestrator", "project-settings.js")).href,
    )) as { SETTINGS_KEYS: Record<string, unknown> };
    assert.deepEqual(
      Object.keys(settingsMod.SETTINGS_KEYS).sort(),
      Object.keys(repoSettingsKeys).sort(),
    );
  });

  it("resolves pr-retro collector script from staged <buildId>/orchestrator/pr-retro.js", async () => {
    const prRetroMod = (await import(
      pathToFileURL(path.join(outDir, buildResult.buildId, "orchestrator", "pr-retro.js")).href,
    )) as { COLLECTOR_SCRIPT_PATH: string };
    const expectedPrRetroCollector = path.join(stageRoot, "scripts", "pr-retro-collect.mjs");
    assert.equal(prRetroMod.COLLECTOR_SCRIPT_PATH, expectedPrRetroCollector);
    assert.ok(fs.existsSync(prRetroMod.COLLECTOR_SCRIPT_PATH));
  });

  it("resolves statuspage server script from staged <buildId>/statuspage/statuspage.js", async () => {
    const statuspageMod = (await import(
      pathToFileURL(path.join(outDir, buildResult.buildId, "statuspage", "statuspage.js")).href,
    )) as { resolveStatuspageServerScript: () => string };
    const expectedStatuspageServer = path.join(stageRoot, "scripts", "statuspage", "statuspage_server.py");
    assert.equal(statuspageMod.resolveStatuspageServerScript(), expectedStatuspageServer);
    assert.ok(fs.existsSync(expectedStatuspageServer));
  });

  it("discovers package agents from staged <buildId>/orchestrator/agents.js", async () => {
    const agentsMod = (await import(
      pathToFileURL(path.join(outDir, buildResult.buildId, "orchestrator", "agents.js")).href,
    )) as { discoverAgents: (cwd: string, scope?: string) => { agents: Array<{ source: string; filePath: string }> } };
    const emptyCwd = makeTempDir("agents-empty-cwd-");
    const discovered = agentsMod.discoverAgents(emptyCwd, "user");
    const pkgAgents = discovered.agents.filter((a) => a.source === "package");
    assert.ok(pkgAgents.length > 0, "expected package-bundled agents to be discovered from staged <buildId>/");
    assert.ok(
      pkgAgents.every((a) => a.filePath.startsWith(path.join(stageRoot, "agents") + path.sep)),
      `expected all package agents under ${path.join(stageRoot, "agents")}`,
    );
  });

  it("resolves async-runner.js from staged <buildId>/orchestrator/async-agents.js", async () => {
    const asyncAgentsMod = (await import(
      pathToFileURL(path.join(outDir, buildResult.buildId, "orchestrator", "async-agents.js")).href,
    )) as { resolveAsyncRunnerPath: () => string };
    const expectedRunner = path.join(outDir, buildResult.buildId, "orchestrator", "async-runner.js");
    assert.equal(asyncAgentsMod.resolveAsyncRunnerPath(), expectedRunner);
    assert.ok(fs.existsSync(expectedRunner));
  });

  it("runs a due cron after an update deleted the build the session loaded", async () => {
    const oldBuild = path.join(outDir, "oldbuild0000");
    fs.cpSync(path.join(outDir, buildResult.buildId), oldBuild, { recursive: true });
    const { registerCron } = (await import(
      pathToFileURL(path.join(oldBuild, "orchestrator", "cron.js")).href,
    )) as typeof import("../../../extensions/orchestrator/cron.js");
    // Everything loaded at startup is in place before the update.
    await new Promise((resolve) => setTimeout(resolve, 500));
    fs.rmSync(oldBuild, { recursive: true });

    const cwd = makeTempDir("cron-after-update-");
    const handlers = new Map<string, Function>();
    let tool: any;
    let started!: (prompt: string) => void;
    const spawned = new Promise<string>((resolve) => { started = resolve; });
    const pi: any = {
      events: { emit() {}, on() {} },
      on: (event: string, fn: Function) => handlers.set(event, fn),
      registerTool: (spec: any) => { tool = spec; },
      registerCommand() {},
      sendUserMessage() {},
    };
    withSubagentChildEnv(undefined, () => {
      registerCron(pi, (_agent: string, prompt: string) => { started(prompt); return { id: "run-1" }; });
    });
    const realSetTimeout = global.setTimeout;
    let fire: Function | undefined;
    (global as any).setTimeout = (fn: Function) => { fire = fn; return { unref() {} }; };
    try {
      handlers.get("session_start")!({}, { cwd, mode: "interactive", hasUI: false, ui: { notify() {} }, isProjectTrusted: () => true, sessionManager: { getSessionId: () => "after-update" } });
      await tool.execute("call", { action: "add", description: "check", task: "Report new PRs", interval_seconds: 60 });
    } finally {
      global.setTimeout = realSetTimeout;
    }
    try {
      await fire!();
      const result = await Promise.race([spawned, new Promise((resolve) => setTimeout(resolve, 2000, "no worker started"))]);
      assert.match(String(result), /Report new PRs/);
    } finally {
      handlers.get("session_shutdown")!({ reason: "quit" });
    }
  });

  it("resolves package rules directory from staged <buildId>/orchestrator/rules.js", () => {
    const rulesFileUrl = pathToFileURL(path.join(outDir, buildResult.buildId, "orchestrator", "rules.js")).href;
    const expectedRulesDir = path.join(stageRoot, "rules");
    assert.equal(path.join(resolvePackageRoot(rulesFileUrl), "rules"), expectedRulesDir);
    assert.ok(fs.existsSync(expectedRulesDir));
  });

  it("skips extensions-dist/package.json to resolve package version from staged <buildId>/orchestrator/session-validation.js", async () => {
    const repoPkg = JSON.parse(fs.readFileSync(path.join(stageRoot, "package.json"), "utf8")) as {
      version: string;
    };
    const sessionValMod = (await import(
      pathToFileURL(path.join(outDir, buildResult.buildId, "orchestrator", "session-validation.js")).href,
    )) as { findPackageVersion: () => string | null };
    assert.ok(fs.existsSync(path.join(outDir, "package.json")));
    assert.equal(sessionValMod.findPackageVersion(), repoPkg.version);
  });
});

describe("extensions/ vs extensions-dist/<buildId>/ relative-path parity (#2042, #2048)", () => {
  it("resolveUiSourceDir matches source path from extensions-dist/<buildId>/", () => {
    const fakeRoot = makeTempDir("ui-parity-");
    const fakeBuildId = "aaaa11112222";
    const cases = [
      ["pidash", "pidash-ui"],
      ["pidiff", "pidiff-ui"],
    ] as const;

    for (const [extName, uiDirName] of cases) {
      const uiSourceDir = path.join(fakeRoot, "extensions", extName, uiDirName);
      fs.mkdirSync(uiSourceDir, { recursive: true });
      fs.mkdirSync(path.join(fakeRoot, "extensions-dist", fakeBuildId, extName), { recursive: true });

      const fromSourceUrl = pathToFileURL(path.join(fakeRoot, "extensions", extName, `${extName}.ts`)).href;
      const fromDistUrl = pathToFileURL(
        path.join(fakeRoot, "extensions-dist", fakeBuildId, extName, `${extName}.js`),
      ).href;

      assert.equal(resolveUiSourceDir(fromSourceUrl, uiDirName), uiSourceDir);
      assert.equal(resolveUiSourceDir(fromDistUrl, uiDirName), uiSourceDir);
    }
  });

  it("resolveAsyncRunnerPath prefers compiled async-runner.js over async-runner.ts", () => {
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

  it("resolveAsyncRunnerPath uses the updated build when an update deleted this session's build", () => {
    const dist = makeTempDir("updated-build-");
    const gone = path.join(dist, "oldbuild0000", "orchestrator");
    const missing = path.join(gone, "async-runner.ts");
    assert.equal(resolveAsyncRunnerPath(gone), missing, "no build-id.json");

    const updated = path.join(dist, "newbuild1111", "orchestrator", "async-runner.js");
    writeTextFile(path.join(dist, "build-id.json"), JSON.stringify({ buildId: "newbuild1111" }));
    assert.equal(resolveAsyncRunnerPath(gone), missing, "build without a runner");
    writeTextFile(updated, "// fixture\n");
    assert.equal(resolveAsyncRunnerPath(gone), updated);

    writeTextFile(path.join(dist, "build-id.json"), JSON.stringify({ buildId: "../newbuild1111" }));
    assert.equal(resolveAsyncRunnerPath(gone), missing, "unsafe build id");
  });

  it("PI_CONFIG_RUNTIME_DIRS includes extensions-dist", () => {
    assert.ok(
      (PI_CONFIG_RUNTIME_DIRS as readonly string[]).includes("extensions-dist"),
      'PI_CONFIG_RUNTIME_DIRS must include "extensions-dist"',
    );
  });

  it("setLoaderPiVersion supplies Priority 3 fallback when other version sources are absent", () => {
    const noPiEntrypoint = path.join(makeTempDir("no-pi-argv-"), "entry.js");
    try {
      resetPiVersionCache();
      assert.equal(getPiVersion({ packageDir: null, argv1: noPiEntrypoint }), null);

      setLoaderPiVersion("1.12.0");
      assert.equal(getPiVersion({ packageDir: null, argv1: noPiEntrypoint }), "1.12.0");

      setLoaderPiVersion("not-a-semver");
      assert.equal(getPiVersion({ packageDir: null, argv1: noPiEntrypoint }), null);
    } finally {
      resetPiVersionCache();
    }
  });
});

describe("buildExtensions — synthetic mini-repo fixtures (#2042)", () => {
  function createMiniRepoFixture(): { miniRepo: string; outDir: string } {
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

    return { miniRepo, outDir };
  }

  it("loads pitasks before coms, so a peer can take tasks as soon as it is listed (#2136)", () => {
    const dir = makeTempDir("ext-order-");
    for (const name of ["ws-hub", "coms", "pitasks", "acp"]) {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, "index.ts"), "");
    }
    assert.deepEqual(discoverExtensionEntrypoints(dir), ["pitasks", "acp", "coms", "ws-hub"]);
  });

  it("rewrites relative .ts imports to .js without ?v query strings", async () => {
    const { miniRepo, outDir } = createMiniRepoFixture();
    const result = await runBuildExtensions({ repoRoot: miniRepo, outDir });

    assert.deepEqual(result.extensions, ["alpha", "beta"]);
    const compiledBeta = fs.readFileSync(path.join(outDir, result.buildId, "beta", "index.js"), "utf8");
    assert.match(compiledBeta, /"\.\.\/_scripts\/bridge\.js"/);
    assert.doesNotMatch(compiledBeta, /\?v=/);
  });

  it("compiles transitive scripts into <buildId>/_scripts/", async () => {
    const { miniRepo, outDir } = createMiniRepoFixture();
    const result = await runBuildExtensions({ repoRoot: miniRepo, outDir });

    assert.equal(result.scriptCount, 2);
    assert.equal(result.helperCount, 1);

    const compiledBridge = fs.readFileSync(path.join(outDir, result.buildId, "_scripts", "bridge.js"), "utf8");
    assert.match(compiledBridge, /"\.\.\/shared\/format\.js"/);
    assert.match(compiledBridge, /"\.\/nested-dep\.js"/);
    assert.doesNotMatch(compiledBridge, /\?v=/);
  });

  it("executes generated index.mjs to register synthetic extensions in alphabetical order", async () => {
    const { miniRepo, outDir } = createMiniRepoFixture();
    await runBuildExtensions({ repoRoot: miniRepo, outDir });

    const mod = (await import(pathToFileURL(path.join(outDir, "index.mjs")).href)) as {
      default: (pi: { seen: string[] }) => Promise<void>;
    };
    const pi = { seen: [] as string[] };
    await mod.default(pi);
    assert.deepEqual(pi.seen, ["alpha:helper-mjs", "beta:helper-mjs:from-script"]);
  });

  it("isolates per-extension failures so healthy extensions still register", async () => {
    const miniRepo = makeTempDir("mini-isolate-");
    const outDir = path.join(miniRepo, "extensions-dist");

    writeTextFile(
      path.join(miniRepo, "extensions", "alpha", "index.ts"),
      'throw new Error("alpha import failure");\n',
    );
    writeTextFile(
      path.join(miniRepo, "extensions", "beta", "index.ts"),
      'export default function () {\n  throw new Error("beta factory failure");\n}\n',
    );
    writeTextFile(
      path.join(miniRepo, "extensions", "gamma", "index.ts"),
      'export default function (pi: { registerCommand: (name: string) => void }) {\n  pi.registerCommand("gamma-ok");\n}\n',
    );

    await runBuildExtensions({ repoRoot: miniRepo, outDir });
    const mod = (await import(pathToFileURL(path.join(outDir, "index.mjs")).href)) as {
      default: (pi: Record<string, unknown>) => Promise<void>;
    };
    const stub = createStubExtensionApi();
    const stderrLines: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      await mod.default(stub.api);
    } finally {
      process.stderr.write = origWrite;
    }

    assert.deepEqual(stub.commands, ["gamma-ok"]);
    const events = stderrLines
      .join("")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: string; extension?: string });
    assert.deepEqual(
      events.map((e) => `${e.event}:${e.extension}`),
      ["extension_load_failed:alpha", "extension_load_failed:beta"],
    );
  });

  it("falls back to structured stderr JSON without caching a no-op logger when install-logger.mjs fails", async () => {
    const miniRepo = makeTempDir("mini-logger-fallback-");
    const outDir = path.join(miniRepo, "extensions-dist");

    writeTextFile(
      path.join(miniRepo, "extensions", "shared", "install-logger.mjs"),
      'throw new Error("broken install logger");\n',
    );
    writeTextFile(
      path.join(miniRepo, "extensions", "alpha", "index.ts"),
      'export default function () { throw new Error("alpha boom"); }\n',
    );
    writeTextFile(
      path.join(miniRepo, "extensions", "beta", "index.ts"),
      'export default function (pi: { registerCommand: (name: string) => void }) { pi.registerCommand("beta-ok"); }\n',
    );

    await runBuildExtensions({ repoRoot: miniRepo, outDir });
    const indexUrl = pathToFileURL(path.join(outDir, "index.mjs")).href;
    const mod = (await import(indexUrl)) as {
      default: (pi: Record<string, unknown>) => Promise<void>;
    };

    const captured: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;

    try {
      const stub1 = createStubExtensionApi();
      await mod.default(stub1.api);
      assert.deepEqual(stub1.commands, ["beta-ok"]);

      // Second call must STILL log to stderr (fallback was not cached as a silent no-op).
      const stub2 = createStubExtensionApi();
      await mod.default(stub2.api);
      assert.deepEqual(stub2.commands, ["beta-ok"]);
    } finally {
      process.stderr.write = origWrite;
    }

    const barrelCacheKey = Symbol.for("pi-config.extensionsDistBarrelCache");
    const cacheMap = (globalThis as Record<symbol, unknown>)[barrelCacheKey] as Map<
      string,
      { log: unknown }
    >;
    const cacheEntry = cacheMap.get(pathToFileURL(outDir + path.sep).href);
    assert.equal(cacheEntry?.log, null, "failed install-logger.mjs must not cache a no-op logger");

    const parsed = captured
      .join("")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: string; extension?: string; error?: string });
    const loadFailures = parsed.filter((e) => e.event === "extension_load_failed");
    assert.equal(loadFailures.length, 2, "both load attempts must emit structured stderr JSON");
    assert.equal(loadFailures[0]?.extension, "alpha");
    assert.match(loadFailures[0]?.error ?? "", /alpha boom/);
    assert.ok(
      parsed.some((e) => e.event === "logger_init_failed" && /broken install logger/.test(e.error ?? "")),
      "expected logger_init_failed event on stderr",
    );
  });

  it("rethrows when every extension fails to load", async () => {
    const miniRepo = makeTempDir("mini-all-fail-");
    const outDir = path.join(miniRepo, "extensions-dist");

    writeTextFile(
      path.join(miniRepo, "extensions", "alpha", "index.ts"),
      'throw new Error("alpha total failure");\n',
    );
    writeTextFile(
      path.join(miniRepo, "extensions", "beta", "index.ts"),
      'export default function () {\n  throw new Error("beta total failure");\n}\n',
    );

    await runBuildExtensions({ repoRoot: miniRepo, outDir });
    const mod = (await import(pathToFileURL(path.join(outDir, "index.mjs")).href)) as {
      default: (pi: Record<string, unknown>) => Promise<void>;
    };
    const stub = createStubExtensionApi();

    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await assert.rejects(() => mod.default(stub.api), /alpha total failure/);
    } finally {
      process.stderr.write = origWrite;
    }
  });

  it("retains the immediately previous <buildId>/ directory across rebuilds so running sessions can lazy-import from it", async () => {
    const miniRepo = makeTempDir("mini-retain-");
    const outDir = path.join(miniRepo, "extensions-dist");

    writeTextFile(
      path.join(miniRepo, "extensions", "shared", "lazy-mod.ts"),
      'export const LAZY_VERSION = "v1";\n',
    );
    writeTextFile(
      path.join(miniRepo, "extensions", "alpha", "index.ts"),
      'export default function (pi: { seen: string[] }) { pi.seen.push("v1"); }\n',
    );
    const v1 = await runBuildExtensions({ repoRoot: miniRepo, outDir });

    writeTextFile(
      path.join(miniRepo, "extensions", "shared", "lazy-mod.ts"),
      'export const LAZY_VERSION = "v2";\n',
    );
    const v2 = await runBuildExtensions({ repoRoot: miniRepo, outDir });
    assert.notEqual(v2.buildId, v1.buildId);

    // Default keepPreviousBuilds = 1 keeps v1 on disk so a running session's lazy import still resolves.
    assert.ok(fs.existsSync(path.join(outDir, v1.buildId, "shared", "lazy-mod.js")));
    const lazyV1 = (await import(
      pathToFileURL(path.join(outDir, v1.buildId, "shared", "lazy-mod.js")).href,
    )) as { LAZY_VERSION: string };
    assert.equal(lazyV1.LAZY_VERSION, "v1");

    // A third build retains v2 (immediately previous active) and prunes v1.
    writeTextFile(
      path.join(miniRepo, "extensions", "shared", "lazy-mod.ts"),
      'export const LAZY_VERSION = "v3";\n',
    );
    const v3 = await runBuildExtensions({ repoRoot: miniRepo, outDir });
    assert.notEqual(v3.buildId, v2.buildId);
    assert.equal(fs.existsSync(path.join(outDir, v1.buildId)), false, "2nd-oldest build must be pruned");
    assert.ok(fs.existsSync(path.join(outDir, v2.buildId, "shared", "lazy-mod.js")), "previous build must be retained");
    assert.ok(fs.existsSync(path.join(outDir, v3.buildId, "shared", "lazy-mod.js")), "active build must exist");
  });

  it("prunes all previous <buildId>/ directories when keepPreviousBuilds is 0", async () => {
    const miniRepo = makeTempDir("mini-prune-all-");
    const outDir = path.join(miniRepo, "extensions-dist");

    writeTextFile(
      path.join(miniRepo, "extensions", "alpha", "index.ts"),
      'export default function (pi: { seen: string[] }) { pi.seen.push("alpha-v1"); }\n',
    );
    const v1 = await runBuildExtensions({ repoRoot: miniRepo, outDir });
    writeTextFile(path.join(outDir, "stale-root.mjs"), "// stale\n");

    writeTextFile(
      path.join(miniRepo, "extensions", "alpha", "index.ts"),
      'export default function (pi: { seen: string[] }) { pi.seen.push("alpha-v2"); }\n',
    );
    const v2 = await runBuildExtensions({ repoRoot: miniRepo, outDir, keepPreviousBuilds: 0 });
    assert.notEqual(v2.buildId, v1.buildId);
    assert.equal(fs.existsSync(path.join(outDir, v1.buildId)), false, "previous build must be pruned when keepPreviousBuilds=0");
    assert.equal(fs.existsSync(path.join(outDir, "stale-root.mjs")), false, "stale root file must be pruned");
    assert.ok(fs.existsSync(path.join(outDir, v2.buildId, "alpha", "index.js")));

    const buildIdDoc = JSON.parse(fs.readFileSync(path.join(outDir, "build-id.json"), "utf8")) as {
      buildId?: string;
    };
    assert.deepEqual(buildIdDoc, { buildId: v2.buildId });
  });

  it("picks up a newly added extension on reload through the cached index.mjs URL", async () => {
    const miniRepo = makeTempDir("mini-add-ext-");
    const outDir = path.join(miniRepo, "extensions-dist");

    writeTextFile(
      path.join(miniRepo, "extensions", "alpha", "index.ts"),
      'export default function (pi: { seen: string[] }) { pi.seen.push("alpha"); }\n',
    );

    const v1 = await runBuildExtensions({ repoRoot: miniRepo, outDir });
    const indexUrl = pathToFileURL(path.join(outDir, "index.mjs")).href;
    const mod1 = (await import(indexUrl)) as {
      default: (pi: { seen: string[] }) => Promise<void>;
    };
    const pi1 = { seen: [] as string[] };
    await mod1.default(pi1);
    assert.deepEqual(pi1.seen, ["alpha"]);

    // Add a brand new extension "gamma" and rebuild in place.
    writeTextFile(
      path.join(miniRepo, "extensions", "gamma", "index.ts"),
      'export default function (pi: { seen: string[] }) { pi.seen.push("gamma"); }\n',
    );
    const v2 = await runBuildExtensions({ repoRoot: miniRepo, outDir });
    assert.notEqual(v2.buildId, v1.buildId);

    // Re-importing the exact same index.mjs URL hits Node's ESM cache, yet must load v2's barrel.mjs with gamma.
    const mod2 = (await import(indexUrl)) as {
      default: (pi: { seen: string[] }) => Promise<void>;
    };
    assert.equal(mod2, mod1, "index.mjs itself must come from Node's ESM cache");

    const pi2 = { seen: [] as string[] };
    await mod2.default(pi2);
    assert.deepEqual(pi2.seen, ["alpha", "gamma"]);
  });

  it("serializes concurrent builds under lock without deleting the active build-id.json directory", async () => {
    const repoA = makeTempDir("mini-conc-a-");
    const repoB = makeTempDir("mini-conc-b-");
    const sharedOutDir = path.join(makeTempDir("mini-conc-out-"), "extensions-dist");

    writeTextFile(
      path.join(repoA, "extensions", "alpha", "index.ts"),
      'export default function (pi: { seen: string[] }) { pi.seen.push("build-A"); }\n',
    );
    writeTextFile(
      path.join(repoB, "extensions", "alpha", "index.ts"),
      'export default function (pi: { seen: string[] }) { pi.seen.push("build-B"); }\n',
    );

    const [resA, resB] = await Promise.all([
      runBuildExtensions({ repoRoot: repoA, outDir: sharedOutDir, keepPreviousBuilds: 0 }),
      runBuildExtensions({ repoRoot: repoB, outDir: sharedOutDir, keepPreviousBuilds: 0 }),
    ]);

    const activeDoc = JSON.parse(
      fs.readFileSync(path.join(sharedOutDir, "build-id.json"), "utf8"),
    ) as { buildId: string };
    assert.ok(
      activeDoc.buildId === resA.buildId || activeDoc.buildId === resB.buildId,
      "active build-id.json must match one of the concurrent builds",
    );
    assert.ok(
      fs.existsSync(path.join(sharedOutDir, activeDoc.buildId, "barrel.mjs")),
      "active build-id.json directory must never be deleted by a concurrent build",
    );
    assert.ok(
      fs.existsSync(path.join(sharedOutDir, activeDoc.buildId, "alpha", "index.js")),
      "active build entrypoint must exist on disk",
    );

    const lockPath = path.join(path.dirname(sharedOutDir), ".extensions-dist.build.lock");
    assert.equal(fs.existsSync(lockPath), false, "build lockfile must be cleaned up after completion");
  });

  it("reclaims a stale dead-PID build lockfile before publishing", async () => {
    const miniRepo = makeTempDir("mini-stale-lock-");
    const outDir = path.join(miniRepo, "extensions-dist");
    const lockPath = path.join(miniRepo, ".extensions-dist.build.lock");

    writeTextFile(
      path.join(miniRepo, "extensions", "alpha", "index.ts"),
      'export default function () { return "ok"; }\n',
    );
    // PID 99999999 is guaranteed non-existent on Linux/macOS.
    writeTextFile(lockPath, JSON.stringify({ pid: 99_999_999, token: "dead-owner" }));

    const result = await runBuildExtensions({ repoRoot: miniRepo, outDir });
    assert.ok(fs.existsSync(path.join(outDir, result.buildId, "alpha", "index.js")));
    assert.equal(fs.existsSync(lockPath), false, "stale lockfile must be reclaimed and unlinked");
  });

  it("preserves existing outDir when a subsequent build fails validation", async () => {
    const cases = [
      {
        label: "unresolved relative import",
        mutate(repoDir: string) {
          writeTextFile(
            path.join(repoDir, "extensions", "alpha", "index.ts"),
            'import { ghost } from "./does-not-exist.js";\nexport default function () { return ghost; }\n',
          );
        },
        errorPattern: /unresolved relative specifier/i,
      },
      {
        label: "no <ext>/index.ts entrypoints",
        mutate(repoDir: string) {
          fs.rmSync(path.join(repoDir, "extensions", "alpha"), { recursive: true, force: true });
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
      writeTextFile(
        path.join(miniRepo, "extensions", "alpha", "index.ts"),
        'export default function () { return "v1-good"; }\n',
      );

      const v1 = await runBuildExtensions({ repoRoot: miniRepo, outDir });
      const prevIndex = fs.readFileSync(path.join(outDir, "index.mjs"), "utf8");
      const prevBuildId = fs.readFileSync(path.join(outDir, "build-id.json"), "utf8");
      const prevAlpha = fs.readFileSync(path.join(outDir, v1.buildId, "alpha", "index.js"), "utf8");

      tc.mutate(miniRepo);

      await assert.rejects(
        () => runBuildExtensions({ repoRoot: miniRepo, outDir }),
        tc.errorPattern,
        `expected rejection for case: ${tc.label}`,
      );

      assert.equal(fs.readFileSync(path.join(outDir, "index.mjs"), "utf8"), prevIndex);
      assert.equal(fs.readFileSync(path.join(outDir, "build-id.json"), "utf8"), prevBuildId);
      assert.equal(fs.readFileSync(path.join(outDir, v1.buildId, "alpha", "index.js"), "utf8"), prevAlpha);
      assert.equal(
        (JSON.parse(prevBuildId) as { buildId: string }).buildId,
        v1.buildId,
      );

      const strayDirs = fs
        .readdirSync(miniRepo)
        .filter((name) => name.includes(".staging-") || name.includes(".backup-"));
      assert.deepEqual(strayDirs, [], `no stray staging/backup dirs after failure (${tc.label})`);
    }
  });

  it("busts Node ESM cache across rebuilds when re-importing the same index.mjs URL", async () => {
    const miniRepo = makeTempDir("mini-reload-");
    const outDir = path.join(miniRepo, "extensions-dist");

    writeTextFile(
      path.join(miniRepo, "extensions", "shared", "version-tag.ts"),
      'export const VERSION_TAG = "v1";\n',
    );
    writeTextFile(
      path.join(miniRepo, "extensions", "alpha", "index.ts"),
      [
        'import { VERSION_TAG } from "../shared/version-tag.ts";',
        "export default function registerAlpha(pi: { tags: string[] }): void {",
        "  pi.tags.push(VERSION_TAG);",
        "}",
        "",
      ].join("\n"),
    );

    const v1 = await runBuildExtensions({ repoRoot: miniRepo, outDir });
    const indexUrl = pathToFileURL(path.join(outDir, "index.mjs")).href;

    const mod1 = (await import(indexUrl)) as {
      default: (pi: { tags: string[] }) => Promise<void>;
    };
    const pi1 = { tags: [] as string[] };
    await mod1.default(pi1);
    assert.deepEqual(pi1.tags, ["v1"]);

    // Edit shared helper to return "v2" and rebuild into the same outDir.
    writeTextFile(
      path.join(miniRepo, "extensions", "shared", "version-tag.ts"),
      'export const VERSION_TAG = "v2";\n',
    );
    const v2 = await runBuildExtensions({ repoRoot: miniRepo, outDir });
    assert.notEqual(v2.buildId, v1.buildId);

    // Re-import the exact same index.mjs URL (hitting Node's ESM cache, simulating Pi /reload).
    const mod2 = (await import(indexUrl)) as {
      default: (pi: { tags: string[] }) => Promise<void>;
    };
    assert.equal(mod2, mod1, "index.mjs itself must come from Node's ESM cache");

    const pi2 = { tags: [] as string[] };
    await mod2.default(pi2);
    assert.deepEqual(pi2.tags, ["v2"]);
  });
});

describe("Pi loadExtensions L1/L2/L3 reload regression in simulated npm user install (#2048)", () => {
  function stageSimulatedNpmInstall(): string {
    const pkgDir = makeTempDir("npm-user-install-");
    fs.copyFileSync(path.join(REPO_ROOT, "package.json"), path.join(pkgDir, "package.json"));
    fs.copyFileSync(path.join(REPO_ROOT, "settings-keys.json"), path.join(pkgDir, "settings-keys.json"));
    for (const dirName of ["scripts", "agents", "rules"] as const) {
      fs.symlinkSync(path.join(REPO_ROOT, dirName), path.join(pkgDir, dirName), "dir");
    }

    // Real npm installs ship runtime deps in node_modules/ WITHOUT @earendil-works/* or typebox
    // (those are peerDependencies provided by Pi's jiti loader alias map).
    const simNodeModules = path.join(pkgDir, "node_modules");
    fs.mkdirSync(simNodeModules, { recursive: true });
    for (const dep of ["strip-json-comments", "ws", "chokidar", "discord.js"] as const) {
      const srcDep = path.join(REPO_ROOT, "node_modules", dep);
      if (fs.existsSync(srcDep)) {
        fs.symlinkSync(srcDep, path.join(simNodeModules, dep), "dir");
      }
    }
    return pkgDir;
  }

  function createModifiedSourceTreeForRebuild(): string {
    const srcRoot = makeTempDir("npm-rebuild-src-");
    fs.symlinkSync(path.join(REPO_ROOT, "scripts"), path.join(srcRoot, "scripts"), "dir");
    const dstExt = path.join(srcRoot, "extensions");
    fs.cpSync(path.join(REPO_ROOT, "extensions"), dstExt, {
      recursive: true,
      filter: (src) => {
        const rel = path.relative(path.join(REPO_ROOT, "extensions"), src).replaceAll("\\", "/");
        return (
          rel !== "pidash/pidash-ui" &&
          rel !== "pidiff/pidiff-ui" &&
          rel !== "shared/ui" &&
          !rel.endsWith("/node_modules")
        );
      },
    });
    // Append a harmless exported marker so buildExtensions computes a distinct buildId.
    const reloadFlagIndex = path.join(dstExt, "reload-flag", "index.ts");
    fs.appendFileSync(reloadFlagIndex, '\nexport const __ISSUE_2048_REBUILD_MARKER__ = "v2";\n', "utf8");
    return srcRoot;
  }

  function countExtensionLoadFailures(homeDir: string): string[] {
    const logsDir = path.join(homeDir, ".pi", "logs");
    if (!fs.existsSync(logsDir)) return [];
    const hits: string[] = [];
    for (const name of fs.readdirSync(logsDir)) {
      const full = path.join(logsDir, name);
      if (!fs.statSync(full).isFile()) continue;
      for (const line of fs.readFileSync(full, "utf8").split(/\r?\n/)) {
        if (line.includes("extension_load_failed")) hits.push(line);
      }
    }
    return hits;
  }

  let expectedComsTools: string[] = [];

  before(async () => {
    await withIsolatedExtensionLoadEnv({ piPackageDir: undefined }, async () => {
      try {
        resetPiVersionCache();
        setLoaderPiVersion(PI_CODING_AGENT_VERSION);
        const sourceComs = (await import(
          pathToFileURL(path.join(REPO_ROOT, "extensions", "coms", "index.ts")).href,
        )) as { default: (pi: Record<string, unknown>) => void };
        const stub = createStubExtensionApi();
        sourceComs.default(stub.api);
        expectedComsTools = stub.tools.filter((name) => name.startsWith("coms_")).sort();
        assert.ok(expectedComsTools.length > 0, "expected source extensions/coms/index.ts to register coms_* tools");
      } finally {
        resetPiVersionCache();
      }
    });
  });

  type BarrelCacheEntry = {
    buildId: string;
    register: unknown;
    factories: Map<string, unknown>;
  };

  async function withSimulatedNpmSession(
    fn: (ctx: {
      simPkgDir: string;
      simOutDir: string;
      indexPath: string;
      fakeCwd: string;
      fakeHome: string;
      fakeAgentDir: string;
      distUrl: string;
      getCacheEntry: () => BarrelCacheEntry | undefined;
      assertHealthyLoad: (
        label: string,
        res: Awaited<ReturnType<typeof discoverAndLoadExtensions>>,
        expectedBuildId: string,
      ) => BarrelCacheEntry;
    }) => Promise<void>,
  ): Promise<void> {
    const simPkgDir = stageSimulatedNpmInstall();
    const simOutDir = path.join(simPkgDir, "extensions-dist");
    const fakeCwd = makeTempDir("npm-reload-cwd-");
    const fakeHome = makeTempDir("npm-reload-home-");
    const restoreHome = withIsolatedHome(fakeHome);

    const savedEnv = new Map<string, string | undefined>();
    const envOverrides: Record<string, string | undefined> = {
      PI_PACKAGE_DIR: undefined,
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

    const indexPath = path.join(simOutDir, "index.mjs");
    const fakeAgentDir = path.join(fakeHome, ".pi", "agent");
    const barrelCacheKey = Symbol.for("pi-config.extensionsDistBarrelCache");
    const distUrl = pathToFileURL(simOutDir + path.sep).href;

    const getCacheEntry = (): BarrelCacheEntry | undefined => {
      const cacheMap = (globalThis as Record<symbol, unknown>)[barrelCacheKey] as
        | Map<string, BarrelCacheEntry>
        | undefined;
      return cacheMap instanceof Map ? cacheMap.get(distUrl) : undefined;
    };

    const assertHealthyLoad = (
      label: string,
      res: Awaited<ReturnType<typeof discoverAndLoadExtensions>>,
      expectedBuildId: string,
    ): BarrelCacheEntry => {
      assert.deepEqual(res.errors, [], `${label}: expected zero loadExtensions errors`);
      assert.equal(res.extensions.length, 1, `${label}: expected barrel extension to load`);
      const ext = res.extensions[0]!;
      const comsTools = [...ext.tools.keys()].filter((name) => name.startsWith("coms_")).sort();
      assert.deepEqual(
        comsTools,
        expectedComsTools,
        `${label}: COMS tools must match source extensions/coms/index.ts exactly`,
      );
      for (const cmd of [
        "coms",
        "pidash",
        "pidiff",
        "tasks",
        "statuspage",
        "pi-ws",
        "reload-flag",
        "pi-config-settings",
      ]) {
        assert.ok(ext.commands.has(cmd), `${label}: expected command "${cmd}" to be registered`);
      }
      for (const tool of ["subagent", "ask_user", "daemon_manage"]) {
        assert.ok(ext.tools.has(tool), `${label}: expected tool "${tool}" to be registered`);
      }
      assert.deepEqual(
        countExtensionLoadFailures(fakeHome),
        [],
        `${label}: expected zero extension_load_failed log entries`,
      );
      const entry = getCacheEntry();
      assert.ok(entry, `${label}: expected barrel cache entry for ${distUrl}`);
      assert.equal(entry.buildId, expectedBuildId, `${label}: barrel cache buildId mismatch`);
      assert.equal(typeof entry.register, "function", `${label}: barrel cache register function missing`);
      assert.equal(
        entry.factories.size,
        EXPECTED_EXTENSIONS.length,
        `${label}: expected all ${EXPECTED_EXTENSIONS.length} extension factories cached`,
      );
      for (const name of EXPECTED_EXTENSIONS) {
        assert.equal(
          typeof entry.factories.get(name),
          "function",
          `${label}: extension "${name}" factory must be registered`,
        );
      }
      return entry;
    };

    try {
      await fn({
        simPkgDir,
        simOutDir,
        indexPath,
        fakeCwd,
        fakeHome,
        fakeAgentDir,
        distUrl,
        getCacheEntry,
        assertHealthyLoad,
      });
    } finally {
      resetPiVersionCache();
      for (const [key, prev] of savedEnv) {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
      restoreHome();
    }
  }

  it("registers all extensions with exact COMS tool parity on L1 initial load", async () => {
    await withSimulatedNpmSession(async ({ simOutDir, indexPath, fakeCwd, fakeAgentDir, assertHealthyLoad }) => {
      const v1 = await runBuildExtensions({ repoRoot: REPO_ROOT, outDir: simOutDir });
      assert.ok(fs.existsSync(path.join(simOutDir, v1.buildId, "barrel.mjs")));
      assert.ok(fs.existsSync(path.join(simOutDir, v1.buildId, "coms", "index.js")));

      const resL1 = await discoverAndLoadExtensions([indexPath], fakeCwd, fakeAgentDir);
      assertHealthyLoad("L1", resL1, v1.buildId);
    });
  });

  it("reuses cached barrel factories with zero split-cache errors on L2 same-buildId reload", async () => {
    await withSimulatedNpmSession(async ({ simOutDir, indexPath, fakeCwd, fakeAgentDir, assertHealthyLoad }) => {
      const v1 = await runBuildExtensions({ repoRoot: REPO_ROOT, outDir: simOutDir });

      const resL1 = await discoverAndLoadExtensions([indexPath], fakeCwd, fakeAgentDir);
      const entryL1 = assertHealthyLoad("L1", resL1, v1.buildId);

      const resL2 = await discoverAndLoadExtensions([indexPath], fakeCwd, fakeAgentDir);
      const entryL2 = assertHealthyLoad("L2", resL2, v1.buildId);
      assert.equal(entryL2, entryL1, "L2 must reuse existing barrel cache entry for same buildId");
    });
  });

  it("loads fresh module graph across all extensions on L3 new-buildId reload", async () => {
    await withSimulatedNpmSession(async ({ simOutDir, indexPath, fakeCwd, fakeAgentDir, assertHealthyLoad }) => {
      const v1 = await runBuildExtensions({ repoRoot: REPO_ROOT, outDir: simOutDir });
      const resL1 = await discoverAndLoadExtensions([indexPath], fakeCwd, fakeAgentDir);
      const entryL1 = assertHealthyLoad("L1", resL1, v1.buildId);

      const v2SrcRoot = createModifiedSourceTreeForRebuild();
      const v2 = await runBuildExtensions({ repoRoot: v2SrcRoot, outDir: simOutDir });
      assert.notEqual(v2.buildId, v1.buildId, "L3 rebuild must produce a distinct buildId");
      assert.ok(
        fs.existsSync(path.join(simOutDir, v1.buildId, "coms", "index.js")),
        "previous v1 buildId dir must be retained for live sessions",
      );
      assert.ok(fs.existsSync(path.join(simOutDir, v2.buildId, "coms", "index.js")));

      const resL3 = await discoverAndLoadExtensions([indexPath], fakeCwd, fakeAgentDir);
      const entryL3 = assertHealthyLoad("L3", resL3, v2.buildId);
      assert.notEqual(entryL3, entryL1, "L3 must replace barrel cache entry for new buildId");
    });
  });
});

describe("package.json sync for pre-compiled extensions (#2042)", () => {
  function readRepoPackageJson(): {
    files?: string[];
    scripts?: Record<string, string>;
    pi?: {
      extensions?: string[];
      prompts?: string[];
      skills?: string[];
      changelogPath?: string;
    };
  } {
    return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      files?: string[];
      scripts?: Record<string, string>;
      pi?: {
        extensions?: string[];
        prompts?: string[];
        skills?: string[];
        changelogPath?: string;
      };
    };
  }

  it("declares ./extensions-dist/index.mjs in package.json pi manifest", () => {
    const pkg = readRepoPackageJson();
    assert.deepEqual(pkg.pi, {
      changelogPath: "./CHANGELOG.md",
      extensions: ["./extensions-dist/index.mjs"],
      prompts: ["./prompts"],
      skills: ["./skills"],
    });
  });

  it("includes extensions-dist/ in package.json files", () => {
    const pkg = readRepoPackageJson();
    assert.ok(Array.isArray(pkg.files) && pkg.files.includes("extensions-dist/"));
  });

  it("wires build:extensions into package.json scripts with --prune-all in prepack", () => {
    const pkg = readRepoPackageJson();
    assert.match(pkg.scripts?.["build:extensions"] ?? "", /scripts\/build-extensions\.mjs/);
    assert.match(pkg.scripts?.prepack ?? "", /\bbuild:extensions\s+--\s+--prune-all\b/);
    assert.match(pkg.scripts?.prepack ?? "", /\bbuild:extension-uis\b/);
  });
});
