import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildExtensions, discoverExtensionEntrypoints } from "../../../scripts/build-extensions.mjs";
import { resolveAsyncRunnerPath } from "../../../extensions/orchestrator/async-agents.js";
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
});

describe("extensions/ vs extensions-dist/<buildId>/ relative-path parity (#2042, #2048)", () => {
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
});

describe("buildExtensions — synthetic mini-repo fixtures (#2042)", () => {
  it("loads pitasks before coms, so a peer can take tasks as soon as it is listed (#2136)", () => {
    const order = discoverExtensionEntrypoints(path.join(REPO_ROOT, "extensions"));
    assert.ok(order.includes("pitasks") && order.indexOf("pitasks") < order.indexOf("coms"), order.join());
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
