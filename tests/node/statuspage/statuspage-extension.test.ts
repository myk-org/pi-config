import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  buildStatuspageRepoUrl,
  defaultTempRoots,
  findGitRepoRoot,
  isInsideTempDir,
  readStatuspageLockfile,
  registerStatuspage,
  slugifyRepoLabel,
  type StatuspageHealth,
} from "../../../extensions/statuspage/statuspage.ts";
import { registerDaemonManageTool } from "../../../extensions/shared/daemon-manager.ts";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
  tryResolveMainCheckoutRoot,
} from "../../../extensions/orchestrator/project-settings.ts";
import { isolatedGitEnv } from "../helpers/isolated-env.ts";

function makeFakePi() {
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const bus = new Map<string, Set<(...args: any[]) => any>>();
  const emitted: Array<{ name: string; data: unknown }> = [];

  const pi: any = {
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    registerTool(def: any) {
      tools.set(def.name, def);
    },
    on(event: string, fn: (...args: any[]) => any) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event)!.push(fn);
    },
    events: {
      on(name: string, fn: (...args: any[]) => any) {
        if (!bus.has(name)) bus.set(name, new Set());
        bus.get(name)!.add(fn);
      },
      emit(name: string, data: unknown) {
        emitted.push({ name, data });
        for (const fn of bus.get(name) || []) fn(data);
      },
    },
  };
  return { pi, commands, tools, handlers, emitted };
}

function makeFakeCtx(cwd: string, mode: "tui" | "rpc" = "tui") {
  const statuses = new Map<string, string | undefined>();
  const notifications: Array<{ msg: string; kind: string }> = [];
  const ctx: any = {
    cwd,
    mode,
    hasUI: mode === "tui",
    ui: {
      theme: { fg: (_c: string, text: string) => text },
      setStatus(key: string, text: string | undefined) {
        statuses.set(key, text);
      },
      notify(msg: string, kind: string) {
        notifications.push({ msg, kind });
      },
    },
  };
  return { ctx, statuses, notifications };
}

describe("extensions/statuspage", () => {
  let tmpDir: string;
  let origEnvEnable: string | undefined;
  let origEnvPort: string | undefined;
  let origSubagent: string | undefined;
  let origSupervisedPeer: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-ext-test-"));
    origEnvEnable = process.env.PI_STATUSPAGE_ENABLE;
    origEnvPort = process.env.PI_STATUSPAGE_PORT;
    origSubagent = process.env.PI_SUBAGENT_CHILD;
    origSupervisedPeer = process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_STATUSPAGE_ENABLE;
    delete process.env.PI_STATUSPAGE_PORT;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    setGlobalSettingsPath(path.join(tmpDir, "global-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    if (origEnvEnable === undefined) delete process.env.PI_STATUSPAGE_ENABLE;
    else process.env.PI_STATUSPAGE_ENABLE = origEnvEnable;
    if (origEnvPort === undefined) delete process.env.PI_STATUSPAGE_PORT;
    else process.env.PI_STATUSPAGE_PORT = origEnvPort;
    if (origSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = origSubagent;
    if (origSupervisedPeer === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
    else process.env.PI_COMS_SUPERVISED_PEER = origSupervisedPeer;
    setGlobalSettingsPath(null);
    clearSettingsCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("slugifies repository labels consistently", () => {
    assert.equal(slugifyRepoLabel("My Repo_1"), "my-repo_1");
    assert.equal(slugifyRepoLabel("   "), "repo");
  });

  it("builds repo-scoped deep-link URLs when a slug is present", () => {
    assert.equal(buildStatuspageRepoUrl(47145, "demo"), "http://127.0.0.1:47145/?repo=demo");
    assert.equal(buildStatuspageRepoUrl(47145, null), "http://127.0.0.1:47145");
  });

  it("reads valid statuspage lockfiles", () => {
    const lockPath = path.join(tmpDir, "statuspage-server.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, port: 47222, hub: true }), "utf8");
    const info = readStatuspageLockfile(lockPath);
    assert.ok(info);
    assert.equal(info.port, 47222);
    assert.equal(info.pid, process.pid);
    assert.equal(info.hub, true);
  });

  it("rejects malformed lockfiles", () => {
    const lockPath = path.join(tmpDir, "bad.lock");
    fs.writeFileSync(lockPath, "{not-json", "utf8");
    assert.equal(readStatuspageLockfile(lockPath), null);
  });

  it("registers a disabled /statuspage command when statuspage_enable is false", async () => {
    process.env.PI_STATUSPAGE_ENABLE = "false";
    const { pi, commands } = makeFakePi();
    registerStatuspage(pi, { lockfilePath: path.join(tmpDir, "sp.lock") });
    const cmd = commands.get("statuspage");
    assert.ok(cmd);

    const { ctx, notifications } = makeFakeCtx(tmpDir);
    await cmd.handler("", ctx);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0].msg, /statuspage is disabled/);
  });

  it("starts statuspage daemon via daemon_manage", async () => {
    const { pi, tools, emitted } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "sp.lock");
    let running = false;
    let spawnedPort = 0;

    registerStatuspage(pi, {
      lockfilePath,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> =>
        running ? { ok: true, status: "ok", port, pid: 12345, hub: true, repos: 1 } : null,
      spawnServerFn: (port) => {
        spawnedPort = port;
        running = true;
      },
      waitReadyFn: async () => true,
      registerRepoFn: async (port, _root, label) => ({
        ok: true,
        slug: slugifyRepoLabel(label),
        url: buildStatuspageRepoUrl(port, slugifyRepoLabel(label)),
      }),
      resolveRepoRootFn: () => "/workspace/acme-app",
    });
    registerDaemonManageTool(pi);

    const { ctx, statuses } = makeFakeCtx("/workspace/acme-app");
    const res = await tools.get("daemon_manage").execute("c1", { name: "statuspage", action: "start" }, undefined, undefined, ctx);

    assert.equal(res.details.ok, true);
    assert.equal(res.details.running, true);
    assert.equal(spawnedPort, 47145);
    assert.equal(res.content[0].text.includes("http://127.0.0.1:47145/?repo=acme-app"), true);
    assert.match(String(statuses.get("9b-statuspage") || ""), /status/);
    assert.ok(emitted.some((e) => e.name === "statuspage:info" && (e.data as any)?.port === 47145));
  });

  it("clears the TUI status link when stopped via /statuspage stop", async () => {
    const { pi, commands, emitted } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "sp.lock");
    fs.writeFileSync(lockfilePath, JSON.stringify({ pid: 99999, port: 47145, hub: true }), "utf8");
    let running = true;
    const stoppedPids: number[] = [];

    registerStatuspage(pi, {
      lockfilePath,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> =>
        running ? { ok: true, status: "ok", port, pid: 99999, hub: true, repos: 1 } : null,
      stopPidFn: (pid) => {
        stoppedPids.push(pid);
        running = false;
        return true;
      },
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx, statuses, notifications } = makeFakeCtx("/workspace/acme-app");
    await commands.get("statuspage").handler("stop", ctx);

    assert.deepEqual(stoppedPids, [99999]);
    assert.equal(statuses.get("9b-statuspage"), undefined);
    assert.match(notifications[0].msg, /statuspage stopped/);
    assert.ok(emitted.some((e) => e.name === "statuspage:info" && e.data === null));
  });

  it("falls back to hub root without a guessed slug when registration fails", async () => {
    const { pi, tools, emitted } = makeFakePi();
    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "sp.lock"),
      probeHealthFn: async (port): Promise<StatuspageHealth | null> => ({
        ok: true,
        status: "ok",
        port,
        pid: 12345,
        hub: true,
        repos: 0,
      }),
      registerRepoFn: async () => ({ ok: false }),
      resolveRepoRootFn: () => "/workspace/unregistered-repo",
    });
    registerDaemonManageTool(pi);

    const { ctx } = makeFakeCtx("/workspace/unregistered-repo");
    const res = await tools.get("daemon_manage").execute("c2", { name: "statuspage", action: "start" }, undefined, undefined, ctx);

    assert.equal(res.details.ok, true);
    assert.equal(res.content[0].text.includes("?repo="), false);
    assert.ok(emitted.some((e) => e.name === "statuspage:info" && (e.data as any)?.slug === null));
  });

  it("does not signal a stale lockfile PID when daemon is not healthy", async () => {
    const { pi, commands } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "stale.lock");
    fs.writeFileSync(lockfilePath, JSON.stringify({ pid: 88888, port: 47145, hub: true }), "utf8");
    const stoppedPids: number[] = [];

    registerStatuspage(pi, {
      lockfilePath,
      probeHealthFn: async () => null,
      stopPidFn: (pid) => {
        stoppedPids.push(pid);
        return true;
      },
    });

    const { ctx } = makeFakeCtx(tmpDir);
    await commands.get("statuspage").handler("stop", ctx);

    assert.deepEqual(stoppedPids, []);
    assert.equal(fs.existsSync(lockfilePath), false);
  });

  it("clears the TUI status link when daemon readiness fails", async () => {
    const { pi, tools, emitted } = makeFakePi();
    let healthy = true;

    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "sp.lock"),
      probeHealthFn: async (port) => (healthy ? { ok: true, status: "ok", port, pid: 100, hub: true, repos: 1 } : null),
      spawnServerFn: () => {},
      waitReadyFn: async () => false,
      registerRepoFn: async (port) => ({ ok: true, slug: "demo", url: `http://127.0.0.1:${port}/?repo=demo` }),
      resolveRepoRootFn: () => "/workspace/demo",
    });
    registerDaemonManageTool(pi);

    const { ctx, statuses } = makeFakeCtx("/workspace/demo");
    await tools.get("daemon_manage").execute("c3", { name: "statuspage", action: "start" }, undefined, undefined, ctx);
    assert.ok(statuses.get("9b-statuspage"));

    healthy = false;
    const failed = await tools.get("daemon_manage").execute("c4", { name: "statuspage", action: "start" }, undefined, undefined, ctx);
    assert.equal(failed.details.ok, false);
    assert.equal(statuses.get("9b-statuspage"), undefined);
    assert.equal(emitted[emitted.length - 1]?.data, null);
  });

  it("ignores stale overlapping session_start results after a newer session starts", async () => {
    const { pi, handlers, emitted } = makeFakePi();
    let resolveOld!: (val: { ok: boolean; slug?: string }) => void;

    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "sp.lock"),
      probeHealthFn: async (port) => ({ ok: true, status: "ok", port, pid: 100, hub: true, repos: 1 }),
      registerRepoFn: async (_port, _root, label) => {
        if (label === "repo-old") {
          return new Promise((r) => {
            resolveOld = r;
          });
        }
        return { ok: true, slug: slugifyRepoLabel(label) };
      },
      resolveRepoRootFn: (cwd) => cwd,
    });

    const onStart = handlers.get("session_start")![0];
    const first = makeFakeCtx("/workspace/repo-old");
    const second = makeFakeCtx("/workspace/repo-new");
    onStart({}, first.ctx);
    await new Promise((r) => setTimeout(r, 10));
    onStart({}, second.ctx);

    await new Promise((r) => setTimeout(r, 20));
    assert.ok(resolveOld, "first session should be in-flight during second session_start");
    resolveOld({ ok: true, slug: "repo-old" });
    await new Promise((r) => setTimeout(r, 20));

    const infos = emitted.filter((e) => e.name === "statuspage:info").map((e) => (e.data as any)?.slug);
    assert.deepEqual(infos, ["repo-new"]);
  });

  it("skips auto-registering a non-git directory on session_start", async () => {
    const { pi, handlers, emitted } = makeFakePi();
    const registered: string[] = [];

    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "sp.lock"),
      probeHealthFn: async (port) => ({ ok: true, status: "ok", port, pid: 100, hub: true, repos: 1 }),
      registerRepoFn: async (_port, root) => {
        registered.push(root);
        return { ok: true, slug: slugifyRepoLabel(path.basename(root)) };
      },
      resolveRepoRootFn: () => null,
    });

    const onStart = handlers.get("session_start")![0];
    const { ctx } = makeFakeCtx("/workspace/not-a-git-repo");
    onStart({ reason: "startup" }, ctx);
    await new Promise((r) => setTimeout(r, 20));

    assert.deepEqual(registered, []);
    const info = emitted.find((e) => e.name === "statuspage:info")?.data as any;
    assert.equal(info?.port, 47145);
    assert.equal(info?.slug, null);
  });

  it("skips auto-registering a temp directory under os.tmpdir() even with .git", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-tmp-git-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: tmpRepo, env: isolatedGitEnv(), stdio: "ignore" });
      assert.equal(isInsideTempDir(tmpRepo), true);
      assert.equal(findGitRepoRoot(tmpRepo), path.resolve(tmpRepo));

      const { pi, handlers, emitted } = makeFakePi();
      const registered: string[] = [];

      registerStatuspage(pi, {
        lockfilePath: path.join(tmpDir, "sp.lock"),
        probeHealthFn: async (port) => ({ ok: true, status: "ok", port, pid: 100, hub: true, repos: 1 }),
        registerRepoFn: async (_port, root) => {
          registered.push(root);
          return { ok: true, slug: slugifyRepoLabel(path.basename(root)) };
        },
      });

      const onStart = handlers.get("session_start")![0];
      const { ctx } = makeFakeCtx(tmpRepo);
      onStart({ reason: "startup" }, ctx);
      await new Promise((r) => setTimeout(r, 20));

      assert.deepEqual(registered, []);
      const info = emitted.find((e) => e.name === "statuspage:info")?.data as any;
      assert.equal(info?.port, 47145);
      assert.equal(info?.slug, null);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("skips auto-spawning statuspage on session_start inside a temp directory with .git", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-tmp-spawn-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: tmpRepo, env: isolatedGitEnv(), stdio: "ignore" });
      const { pi, handlers } = makeFakePi();
      let spawned = false;

      registerStatuspage(pi, {
        lockfilePath: path.join(tmpDir, "sp.lock"),
        probeHealthFn: async () => null,
        spawnServerFn: () => {
          spawned = true;
        },
      });

      const onStart = handlers.get("session_start")![0];
      const { ctx } = makeFakeCtx(tmpRepo);
      onStart({ reason: "startup" }, ctx);
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(spawned, false);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("rejects an empty .git directory that git does not recognize", () => {
    const fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-fake-git-"));
    try {
      fs.mkdirSync(path.join(fakeRepo, ".git"));
      assert.equal(findGitRepoRoot(fakeRepo), null);
    } finally {
      fs.rmSync(fakeRepo, { recursive: true, force: true });
    }
  });

  it("resolves a linked git worktree to its main checkout root", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-wt-test-"));
    try {
      const mainRepo = path.join(base, "main-repo");
      const wtDir = path.join(base, "linked-wt");
      fs.mkdirSync(mainRepo);
      const gitEnv = isolatedGitEnv({
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      });
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: mainRepo, env: gitEnv, stdio: "ignore" });
      fs.writeFileSync(path.join(mainRepo, "a.txt"), "hi\n", "utf8");
      execFileSync("git", ["add", "a.txt"], { cwd: mainRepo, env: gitEnv, stdio: "ignore" });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo, env: gitEnv, stdio: "ignore" });
      execFileSync("git", ["worktree", "add", "-q", "-b", "feat/wt", wtDir], {
        cwd: mainRepo,
        env: gitEnv,
        stdio: "ignore",
      });
      assert.equal(findGitRepoRoot(wtDir), path.resolve(mainRepo));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("classifies paths inside vs outside os.tmpdir() without matching sibling /tmp-other prefixes", () => {
    assert.equal(isInsideTempDir("/workspace/real-project"), false);
    assert.equal(isInsideTempDir("/tmp-other/real-project"), false);
    assert.equal(isInsideTempDir("/tmp/ephemeral-project"), true);
  });

  it("omits POSIX /tmp from default temp roots on win32", () => {
    assert.deepEqual(defaultTempRoots("win32", "C:\\Users\\dev\\AppData\\Local\\Temp"), [
      "C:\\Users\\dev\\AppData\\Local\\Temp",
    ]);
    assert.deepEqual(defaultTempRoots("linux", "/var/tmp/custom"), ["/var/tmp/custom", "/tmp"]);
  });

  it("resolves a newly initialized git repository even after a cached non-git lookup", () => {
    const freshDir = path.join(tmpDir, "freshly-inited");
    fs.mkdirSync(freshDir);
    // Prime the shared negative cache before `git init`.
    assert.equal(tryResolveMainCheckoutRoot(freshDir), null);
    execFileSync("git", ["init", "-q"], { cwd: freshDir, env: isolatedGitEnv(), stdio: "ignore" });
    assert.equal(findGitRepoRoot(freshDir), fs.realpathSync(freshDir));
  });

  it("auto-registers a real git repository outside temp roots on session_start", async () => {
    const realRepo = path.join(tmpDir, "real-project");
    fs.mkdirSync(realRepo);
    execFileSync("git", ["init", "-q"], { cwd: realRepo, env: isolatedGitEnv(), stdio: "ignore" });
    const expectedRoot = fs.realpathSync(realRepo);

    const { pi, handlers, emitted } = makeFakePi();
    const registered: string[] = [];

    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "sp.lock"),
      tempRoots: [path.join(tmpDir, "isolated-os-tmp")],
      probeHealthFn: async (port) => ({ ok: true, status: "ok", port, pid: 100, hub: true, repos: 1 }),
      registerRepoFn: async (_port, root, label) => {
        registered.push(root);
        return { ok: true, slug: slugifyRepoLabel(label) };
      },
    });

    const onStart = handlers.get("session_start")![0];
    const { ctx } = makeFakeCtx(realRepo);
    onStart({ reason: "startup" }, ctx);
    await new Promise((r) => setTimeout(r, 20));

    assert.deepEqual(registered, [expectedRoot]);
    const info = emitted.find((e) => e.name === "statuspage:info")?.data as any;
    assert.equal(info?.slug, "real-project");
  });

  it("keeps /statuspage usable in a non-git directory without registering that cwd", async () => {
    const { pi, commands } = makeFakePi();
    const registered: string[] = [];
    const spawnedRoots: Array<string | null> = [];
    let running = false;

    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "sp.lock"),
      probeHealthFn: async (port) =>
        running ? { ok: true, status: "ok", port, pid: 100, hub: true, repos: 0 } : null,
      spawnServerFn: (_port, repoRoot) => {
        spawnedRoots.push(repoRoot);
        running = true;
      },
      waitReadyFn: async () => true,
      registerRepoFn: async (_port, root) => {
        registered.push(root);
        return { ok: true, slug: slugifyRepoLabel(path.basename(root)) };
      },
      resolveRepoRootFn: () => null,
    });

    const { ctx, notifications } = makeFakeCtx("/workspace/not-a-git-repo");
    await commands.get("statuspage").handler("", ctx);

    assert.deepEqual(spawnedRoots, [null]);
    assert.deepEqual(registered, []);
    assert.ok(notifications.some((n) => n.msg.includes("http://127.0.0.1:47145") && !n.msg.includes("?repo=")));
  });

  it("clears the rendered status report when the last hub repo is pruned", async () => {
    const _require = createRequire(import.meta.url);
    const { JSDOM } = _require("jsdom") as {
      JSDOM: new (
        html: string,
        options?: { url?: string; runScripts?: string; beforeParse?: (window: Record<string, unknown>) => void },
      ) => { window: any };
    };
    const htmlPath = path.resolve(import.meta.dirname, "../../../scripts/statuspage/statuspage.html");
    const initialData = {
      generated_at: "2026-12-03T12:00:00Z",
      repo: "acme/deleted-app",
      prs: [{ number: 42, title: "Old PR", url: "https://example/42", ready_for_user: true, head_ref: "feat/old" }],
      no_pr: [],
      scratch: [],
      merged: [],
      coms_peers: [],
      running_agents: [],
      open_issues: [],
      stage: null,
      attention: [],
      summary: { open: 1, qodo_approved: 1, failing_check: 0, ready_for_user: 1 },
    };
    const html = fs
      .readFileSync(htmlPath, "utf8")
      .replace("__TITLE__", "acme/deleted-app — PR status")
      .replace("__FAVICON__", "")
      .replace("__SHARED_THEME_CSS__", "")
      .replace("__HEADING__", "acme/deleted-app PR status")
      .replace("__META__", "")
      .replace("__DATA__", JSON.stringify(initialData).replace(/<\//g, "<\\/"))
      .replace("__PODMAN_BUILD__", "")
      .replace("__STAGE__", "")
      .replace("__ATTENTION__", "")
      .replace("__CARDS__", "")
      .replace("__NO_PR__", "")
      .replace("__RUNNING_AGENTS__", "")
      .replace("__COMS_PEERS__", "")
      .replace("__OPEN_ISSUES__", "")
      .replace("__MERGED__", "");

    let currentRepos: Array<Record<string, unknown>> = [
      { slug: "deleted-app", label: "deleted-app", name: "acme/deleted-app", path: "/workspace/deleted-app", summary: initialData.summary },
    ];
    let onReposEvent: (() => void) | null = null;

    const dom = new JSDOM(html, {
      url: "http://127.0.0.1:47145/",
      runScripts: "dangerously",
      beforeParse(window: Record<string, unknown>) {
        window.EventSource = class MockEventSource {
          readyState = 1;
          addEventListener(type: string, fn: () => void) {
            if (type === "repos") onReposEvent = fn;
          }
          close() {}
        };
        (window.EventSource as any).CLOSED = 2;
        window.setInterval = () => 0;
        window.fetch = async (rawUrl: string) => {
          const clean = String(rawUrl).split("?")[0];
          if (clean === "/repos.json") {
            return { ok: true, status: 200, json: async () => ({ multi: true, hub: true, repos: currentRepos }) };
          }
          if (clean === "/r/deleted-app/status.json") {
            return { ok: true, status: 200, json: async () => initialData };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        };
      },
    });

    await new Promise((r) => setTimeout(r, 40));
    assert.ok(dom.window.document.getElementById("page-title").textContent.includes("acme/deleted-app"));
    assert.ok(dom.window.document.getElementById("prs").textContent.includes("Old PR"));
    const triggerRepos = onReposEvent as (() => void) | null;
    assert.ok(triggerRepos, "hub SSE listener should subscribe to repos events");

    currentRepos = [];
    triggerRepos();
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(dom.window.document.getElementById("repo-tabs").textContent.includes("No projects registered yet."));
    assert.equal(dom.window.document.getElementById("page-title").textContent.includes("acme/deleted-app"), false);
    assert.equal(dom.window.document.getElementById("prs").textContent.includes("Old PR"), false);
    assert.equal(dom.window.document.getElementById("statuspage-favicon")?.getAttribute("data-ready"), "0");
    dom.window.close();
  });

  it("renders collapsible zero-state cards for empty running-agents, coms-peers, open-issues, and merged sections", async () => {
    const _require = createRequire(import.meta.url);
    const { JSDOM } = _require("jsdom") as {
      JSDOM: new (
        html: string,
        options?: { url?: string; runScripts?: string; beforeParse?: (window: Record<string, unknown>) => void },
      ) => { window: any };
    };
    const htmlPath = path.resolve(import.meta.dirname, "../../../scripts/statuspage/statuspage.html");
    const initialData = {
      generated_at: "2026-12-06T10:00:00Z",
      repo: "acme/empty-sections",
      prs: [],
      no_pr: [],
      scratch: [],
      merged: [],
      coms_peers: [],
      running_agents: [],
      open_issues: [],
      stage: null,
      attention: [],
      summary: { open: 0, qodo_approved: 0, failing_check: 0, ready_for_user: 0 },
    };
    const html = fs
      .readFileSync(htmlPath, "utf8")
      .replace("__TITLE__", "acme/empty-sections — PR status")
      .replace("__FAVICON__", "")
      .replace("__SHARED_THEME_CSS__", "")
      .replace("__HEADING__", "acme/empty-sections PR status")
      .replace("__META__", "")
      .replace("__DATA__", JSON.stringify(initialData).replace(/<\//g, "<\\/"))
      .replace("__PODMAN_BUILD__", "")
      .replace("__STAGE__", "")
      .replace("__ATTENTION__", "")
      .replace("__CARDS__", "")
      .replace("__NO_PR__", "")
      .replace("__RUNNING_AGENTS__", "")
      .replace("__COMS_PEERS__", "")
      .replace("__OPEN_ISSUES__", "")
      .replace("__MERGED__", "");

    const dom = new JSDOM(html, {
      url: "http://127.0.0.1:47145/",
      runScripts: "dangerously",
      beforeParse(window: Record<string, unknown>) {
        window.EventSource = class MockEventSource {
          readyState = 2;
          addEventListener() {}
          close() {}
        };
        (window.EventSource as any).CLOSED = 2;
        window.setInterval = () => 0;
        window.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    const expected: Array<[string, string, string, string]> = [
      ["running-agents", "running-agents", "Running agents — 0", "No running agents."],
      ["coms-peers", "coms-peers", "COMS peers — 0", "No live COMS peers."],
      ["open-issues", "open-issues", "Open issues — 0", "No open issues."],
      ["merged", "merged", "Recently merged — 0", "No recently merged PRs."],
    ];
    for (const [containerId, dataKey, summaryText, noteText] of expected) {
      const container = dom.window.document.getElementById(containerId);
      assert.ok(container, `missing container #${containerId}`);
      const details = container.querySelector(`details.card.legend-card[data-key="${dataKey}"]`);
      assert.ok(details, `expected collapsible details[data-key="${dataKey}"] when empty`);
      assert.equal(details.open, false, `details[data-key="${dataKey}"] should be collapsed by default`);
      assert.ok(details.querySelector("summary.legend-head")?.textContent?.includes(summaryText));
      assert.equal(details.querySelector(".body .note")?.textContent?.trim(), noteText);
      assert.equal(details.querySelector("table"), null, `empty ${dataKey} should render note, not an empty table`);
    }
    dom.window.close();
  });
});
