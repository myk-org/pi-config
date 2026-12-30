import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  buildStatuspageRepoUrl,
  findGitRepoRoot,
  isInsideTempDir,
  readStatuspageLockfile,
  registerStatuspage,
  resolveRegisteredStatuspageSlug,
  resolveRemoteStatuspageTarget,
  slugifyRepoLabel,
  type StatuspageHealth,
} from "../../../extensions/statuspage/statuspage.ts";
import { fetchHubPort, resolveHubAddress, resolveRemoteHubHttpTarget } from "../../../extensions/shared/hub-http.ts";
import { registerDaemonManageTool } from "../../../extensions/shared/daemon-manager.ts";
import {
  clearSettingsCache,
  getSetting,
  setGlobalSettingsPath,
  SETTINGS_KEYS,
  tryResolveMainCheckoutRoot,
  validateSetting,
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
  let origEnvRemoteUrl: string | undefined;
  let origEnvWsBind: string | undefined;
  let origEnvStatuspageBind: string | undefined;
  let origSubagent: string | undefined;
  let origSupervisedPeer: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-ext-test-"));
    origEnvEnable = process.env.PI_STATUSPAGE_ENABLE;
    origEnvPort = process.env.PI_STATUSPAGE_PORT;
    origEnvRemoteUrl = process.env.PI_WS_REMOTE_URL;
    origEnvWsBind = process.env.PI_WS_BIND;
    origEnvStatuspageBind = process.env.PI_STATUSPAGE_BIND;
    origSubagent = process.env.PI_SUBAGENT_CHILD;
    origSupervisedPeer = process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_STATUSPAGE_ENABLE;
    delete process.env.PI_STATUSPAGE_PORT;
    delete process.env.PI_WS_REMOTE_URL;
    delete process.env.PI_WS_BIND;
    delete process.env.PI_STATUSPAGE_BIND;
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
    if (origEnvRemoteUrl === undefined) delete process.env.PI_WS_REMOTE_URL;
    else process.env.PI_WS_REMOTE_URL = origEnvRemoteUrl;
    if (origEnvWsBind === undefined) delete process.env.PI_WS_BIND;
    else process.env.PI_WS_BIND = origEnvWsBind;
    if (origEnvStatuspageBind === undefined) delete process.env.PI_STATUSPAGE_BIND;
    else process.env.PI_STATUSPAGE_BIND = origEnvStatuspageBind;
    if (origSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = origSubagent;
    if (origSupervisedPeer === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
    else process.env.PI_COMS_SUPERVISED_PEER = origSupervisedPeer;
    setGlobalSettingsPath(null);
    clearSettingsCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("slugifies labels, builds repo URLs, and parses or rejects lockfiles", () => {
    assert.equal(slugifyRepoLabel("My Repo_1"), "my-repo_1");
    assert.equal(slugifyRepoLabel("   "), "repo");
    assert.equal(buildStatuspageRepoUrl(47145, "demo"), "http://127.0.0.1:47145/?repo=demo");
    assert.equal(buildStatuspageRepoUrl(47145, null), "http://127.0.0.1:47145");

    const lockPath = path.join(tmpDir, "statuspage-server.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, port: 47222, hub: true }), "utf8");
    const info = readStatuspageLockfile(lockPath);
    assert.ok(info);
    assert.equal(info.pid, process.pid);
    assert.equal(info.port, 47222);
    assert.equal(info.hub, true);

    const badPath = path.join(tmpDir, "bad.lock");
    fs.writeFileSync(badPath, "{not-json", "utf8");
    assert.equal(readStatuspageLockfile(badPath), null);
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

  it("survives a machine without python3", async (t) => {
    const { pi, tools } = makeFakePi();
    const child = Object.assign(new EventEmitter(), { pid: undefined, unref: () => {} });
    const spawnMock = t.mock.method(childProcess, "spawn", () => child);
    syncBuiltinESMExports();
    try {
      registerStatuspage(pi, {
        lockfilePath: path.join(tmpDir, "sp.lock"),
        probeHealthFn: async () => null,
        waitReadyFn: async () => false,
        resolveRepoRootFn: () => null,
      });
      registerDaemonManageTool(pi);
      await tools.get("daemon_manage").execute("c1", { action: "start", name: "statuspage" }, undefined, undefined, makeFakeCtx(tmpDir).ctx);
      assert.equal(spawnMock.mock.callCount(), 1);
      assert.doesNotThrow(() => child.emit("error", new Error("spawn python3 ENOENT")));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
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

  it("skips auto-registering and auto-spawning inside temp directories even with .git", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-tmp-git-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: tmpRepo, env: isolatedGitEnv(), stdio: "ignore" });
      assert.equal(isInsideTempDir(tmpRepo), true);
      assert.equal(findGitRepoRoot(tmpRepo), path.resolve(tmpRepo));

      const { pi, handlers, emitted } = makeFakePi();
      const registered: string[] = [];
      let spawned = false;

      registerStatuspage(pi, {
        lockfilePath: path.join(tmpDir, "sp.lock"),
        probeHealthFn: async () => null,
        spawnServerFn: () => { spawned = true; },
        registerRepoFn: async (_port, root) => {
          registered.push(root);
          return { ok: true, slug: slugifyRepoLabel(path.basename(root)) };
        },
      });

      handlers.get("session_start")![0]({ reason: "startup" }, makeFakeCtx(tmpRepo).ctx);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(spawned, false);
      assert.deepEqual(registered, []);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("classifies temp roots, rejects empty .git, resolves linked worktrees and freshly inited repos", () => {
    assert.equal(isInsideTempDir("/workspace/real-project"), false);
    assert.equal(isInsideTempDir("/tmp-other/real-project"), false);
    assert.equal(isInsideTempDir("/tmp/ephemeral-project"), true);

    const fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-fake-git-"));
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-wt-test-"));
    try {
      fs.mkdirSync(path.join(fakeRepo, ".git"));
      assert.equal(findGitRepoRoot(fakeRepo), null);

      const freshDir = path.join(tmpDir, "freshly-inited");
      fs.mkdirSync(freshDir);
      assert.equal(tryResolveMainCheckoutRoot(freshDir), null);
      execFileSync("git", ["init", "-q"], { cwd: freshDir, env: isolatedGitEnv(), stdio: "ignore" });
      assert.equal(findGitRepoRoot(freshDir), fs.realpathSync(freshDir));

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
      execFileSync("git", ["worktree", "add", "-q", "-b", "feat/wt", wtDir], { cwd: mainRepo, env: gitEnv, stdio: "ignore" });
      assert.equal(findGitRepoRoot(wtDir), path.resolve(mainRepo));
    } finally {
      fs.rmSync(fakeRepo, { recursive: true, force: true });
      fs.rmSync(base, { recursive: true, force: true });
    }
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

  it("validates statuspage_refresh_interval_minutes (default 10, 0 valid, negative rejected, global_only)", () => {
    const def = SETTINGS_KEYS.statuspage_refresh_interval_minutes;
    assert.ok(def);
    assert.equal(def.default, 10);
    assert.equal(def.global_only, true);
    assert.equal(def.env, "PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES");
    assert.equal(def.group, "Status Page");

    assert.deepEqual(validateSetting("statuspage_refresh_interval_minutes", 0), { ok: true, value: 0 });
    assert.deepEqual(validateSetting("statuspage_refresh_interval_minutes", 10), { ok: true, value: 10 });
    assert.equal(validateSetting("statuspage_refresh_interval_minutes", -1).ok, false);
    assert.equal(validateSetting("statuspage_refresh_interval_minutes", 1441).ok, false);
    assert.equal(validateSetting("statuspage_refresh_interval_minutes", 1.5).ok, false);

    const prevEnv = process.env.PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES;
    try {
      delete process.env.PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES;
      const globalFile = path.join(tmpDir, "global-settings.json");
      fs.writeFileSync(globalFile, JSON.stringify({ statuspage_refresh_interval_minutes: 0 }), "utf8");
      setGlobalSettingsPath(globalFile);
      clearSettingsCache();
      assert.equal(getSetting(tmpDir, "statuspage_refresh_interval_minutes"), 0);

      // Project settings cannot override global_only key
      const projDir = path.join(tmpDir, "proj");
      fs.mkdirSync(path.join(projDir, ".pi"), { recursive: true });
      fs.writeFileSync(
        path.join(projDir, ".pi", "pi-config-settings.json"),
        JSON.stringify({ statuspage_refresh_interval_minutes: 5 }),
        "utf8",
      );
      clearSettingsCache();
      assert.equal(getSetting(projDir, "statuspage_refresh_interval_minutes"), 0);

      // Default when unset
      fs.writeFileSync(globalFile, JSON.stringify({}), "utf8");
      clearSettingsCache();
      assert.equal(getSetting(projDir, "statuspage_refresh_interval_minutes"), 10);
    } finally {
      if (prevEnv === undefined) delete process.env.PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES;
      else process.env.PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES = prevEnv;
      clearSettingsCache();
    }
  });

  it("forwards explicit PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES env override on spawn, leaves global unset for hot-reload", async () => {
    const prevEnv = process.env.PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES;
    try {
      delete process.env.PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES;
      clearSettingsCache();
      const spawnedIntervals: Array<number | null | undefined> = [];
      const { pi, tools } = makeFakePi();
      const { ctx } = makeFakeCtx(tmpDir);
      registerDaemonManageTool(pi);
      registerStatuspage(pi, {
        lockfilePath: path.join(tmpDir, "sp-ar.lock"),
        probeHealthFn: async () => null,
        spawnServerFn: (_port, _repo, _lock, _bind, refreshOverride) => {
          spawnedIntervals.push(refreshOverride);
        },
        waitReadyFn: async () => true,
        registerRepoFn: async () => ({ ok: true, slug: "demo" }),
        resolveRepoRootFn: () => null,
      });

      await tools.get("daemon_manage").execute("ar1", { name: "statuspage", action: "start" }, undefined, undefined, ctx);
      assert.equal(spawnedIntervals[0], null);

      process.env.PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES = "3";
      clearSettingsCache();
      await tools.get("daemon_manage").execute("ar2", { name: "statuspage", action: "start" }, undefined, undefined, ctx);
      assert.equal(spawnedIntervals[1], 3);
    } finally {
      if (prevEnv === undefined) delete process.env.PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES;
      else process.env.PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES = prevEnv;
      clearSettingsCache();
    }
  });

  it("displays Auto: 10m / Auto: off indicator next to Refresh and live-updates via SSE auto_refresh events", async () => {
    const _require = createRequire(import.meta.url);
    const { JSDOM } = _require("jsdom") as {
      JSDOM: new (
        html: string,
        options?: { url?: string; runScripts?: string; beforeParse?: (window: Record<string, unknown>) => void },
      ) => { window: any };
    };
    const htmlPath = path.resolve(import.meta.dirname, "../../../scripts/statuspage/statuspage.html");
    const initialData = {
      generated_at: "2026-12-14T12:00:00Z",
      repo: "acme/demo",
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
      .replace("__TITLE__", "acme/demo — PR status")
      .replace("__FAVICON__", "")
      .replace("__SHARED_THEME_CSS__", "")
      .replace("__HEADING__", "acme/demo PR status")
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

    let onAutoRefresh: ((ev: { data: string }) => void) | null = null;
    const dom = new JSDOM(html, {
      url: "http://127.0.0.1:47145/",
      runScripts: "dangerously",
      beforeParse(window: Record<string, unknown>) {
        window.EventSource = class MockEventSource {
          readyState = 1;
          addEventListener(type: string, fn: (ev: { data: string }) => void) {
            if (type === "auto_refresh") onAutoRefresh = fn;
          }
          close() {}
        };
        (window.EventSource as any).CLOSED = 2;
        window.setInterval = () => 0;
        window.fetch = async (rawUrl: string) => {
          const clean = String(rawUrl).split("?")[0];
          if (clean === "/repos.json") {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                multi: false,
                hub: false,
                repos: [],
                auto_refresh: {
                  enabled: true,
                  interval_minutes: 10,
                  running: false,
                  last_run_at: "",
                  next_run_at: "2026-12-14T12:10:00+00:00",
                  last_error: "",
                  version: 1,
                },
              }),
            };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        };
      },
    });

    await new Promise((r) => setTimeout(r, 40));
    const chip = dom.window.document.getElementById("auto-refresh-status");
    assert.ok(chip);
    assert.equal(chip.textContent, "Auto: 10m");
    assert.equal(chip.getAttribute("data-auto-refresh-enabled"), "1");
    assert.match(chip.title, /Auto-refresh every 10m/);
    assert.match(chip.title, /next:/);

    const pushSse = onAutoRefresh as ((ev: { data: string }) => void) | null;
    assert.ok(pushSse, "SSE should subscribe to auto_refresh events");

    pushSse({
      data: JSON.stringify({
        enabled: false,
        interval_minutes: 0,
        running: false,
        last_run_at: "2026-12-14T12:05:00+00:00",
        next_run_at: "",
        last_error: "",
        version: 2,
      }),
    });
    assert.equal(chip.textContent, "Auto: off");
    assert.equal(chip.getAttribute("data-auto-refresh-enabled"), "0");
    assert.match(chip.title, /disabled/);

    // Stale lower-version payload must not overwrite newer SSE state
    pushSse({
      data: JSON.stringify({
        enabled: true,
        interval_minutes: 10,
        running: false,
        last_run_at: "",
        next_run_at: "2026-12-14T12:10:00+00:00",
        last_error: "",
        version: 1,
      }),
    });
    assert.equal(chip.textContent, "Auto: off");

    pushSse({
      data: JSON.stringify({
        enabled: true,
        interval_minutes: 5,
        running: true,
        last_run_at: "2026-12-14T12:05:00+00:00",
        next_run_at: "",
        last_error: "",
        version: 3,
      }),
    });
    assert.equal(chip.textContent, "Auto: 5m…");
    assert.match(chip.title, /running now/);
    dom.window.close();
  });

  it("refreshes Usage tab after the daemon completes its first auto-refresh tick", async () => {
    const _require = createRequire(import.meta.url);
    const { JSDOM } = _require("jsdom") as {
      JSDOM: new (
        html: string,
        options?: { url?: string; runScripts?: string; beforeParse?: (window: Record<string, unknown>) => void },
      ) => { window: any };
    };
    const htmlPath = path.resolve(import.meta.dirname, "../../../scripts/statuspage/statuspage.html");
    const initialData = {
      generated_at: "2026-12-14T12:00:00Z",
      repo: "acme/demo",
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
      .replace("__TITLE__", "acme/demo — PR status")
      .replace("__FAVICON__", "")
      .replace("__SHARED_THEME_CSS__", "")
      .replace("__HEADING__", "acme/demo PR status")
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

    let onAutoRefresh: ((ev: { data: string }) => void) | null = null;
    let usageFetches = 0;
    const dom = new JSDOM(html, {
      url: "http://127.0.0.1:47145/?view=usage",
      runScripts: "dangerously",
      beforeParse(window: Record<string, unknown>) {
        window.EventSource = class MockEventSource {
          readyState = 1;
          addEventListener(type: string, fn: (ev: { data: string }) => void) {
            if (type === "auto_refresh") onAutoRefresh = fn;
          }
          close() {}
        };
        (window.EventSource as any).CLOSED = 2;
        window.setInterval = () => 0;
        window.fetch = async (rawUrl: string) => {
          const clean = String(rawUrl).split("?")[0];
          if (clean === "/api/usage") {
            usageFetches++;
            return {
              ok: true,
              status: 200,
              json: async () => ({
                totals: { input: 0, output: 0, cache_read: 0, cache_write: 0, total_tokens: 0, cost_usd: 0, messages: 0, sessions: 0 },
                models: [],
                kinds: [],
                projects: [],
                active_days: [],
              }),
            };
          }
          if (clean === "/repos.json") {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                multi: false,
                hub: false,
                repos: [],
                auto_refresh: {
                  enabled: true,
                  interval_minutes: 10,
                  running: false,
                  last_run_at: "",
                  next_run_at: "2026-12-14T12:10:00+00:00",
                  last_error: "",
                  version: 0,
                },
              }),
            };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        };
      },
    });

    await new Promise((r) => setTimeout(r, 40));
    const beforeTick = usageFetches;
    assert.ok(beforeTick >= 1);

    const pushSse = onAutoRefresh as ((ev: { data: string }) => void) | null;
    assert.ok(pushSse);
    pushSse({
      data: JSON.stringify({
        enabled: true,
        interval_minutes: 10,
        running: false,
        last_run_at: "2026-12-14T12:10:00+00:00",
        next_run_at: "2026-12-14T12:20:00+00:00",
        last_error: "",
        version: 1,
      }),
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(usageFetches, beforeTick + 1);
    dom.window.close();
  });

  it("resets auto-refresh version tracking after a daemon restart and ignores a delayed /repos.json from the previous daemon", async () => {
    const _require = createRequire(import.meta.url);
    const { JSDOM } = _require("jsdom") as {
      JSDOM: new (
        html: string,
        options?: { url?: string; runScripts?: string; beforeParse?: (window: Record<string, unknown>) => void },
      ) => { window: any };
    };
    const htmlPath = path.resolve(import.meta.dirname, "../../../scripts/statuspage/statuspage.html");
    const initialData = {
      generated_at: "2026-12-14T12:00:00Z",
      repo: "acme/demo",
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
      .replace("__TITLE__", "acme/demo — PR status")
      .replace("__FAVICON__", "")
      .replace("__SHARED_THEME_CSS__", "")
      .replace("__HEADING__", "acme/demo PR status")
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

    let onAutoRefresh: ((ev: { data: string }) => void) | null = null;
    let resolveDelayedRepos!: (val: any) => void;
    const delayedReposPromise = new Promise<any>((resolve) => {
      resolveDelayedRepos = resolve;
    });

    const dom = new JSDOM(html, {
      url: "http://127.0.0.1:47145/",
      runScripts: "dangerously",
      beforeParse(window: Record<string, unknown>) {
        window.EventSource = class MockEventSource {
          readyState = 1;
          addEventListener(type: string, fn: (ev: { data: string }) => void) {
            if (type === "auto_refresh") onAutoRefresh = fn;
          }
          close() {}
        };
        (window.EventSource as any).CLOSED = 2;
        window.setInterval = () => 0;
        window.fetch = async (rawUrl: string) => {
          const clean = String(rawUrl).split("?")[0];
          if (clean === "/repos.json") {
            return delayedReposPromise;
          }
          return { ok: false, status: 404, json: async () => ({}) };
        };
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    const chip = dom.window.document.getElementById("auto-refresh-status");
    assert.ok(chip);
    const pushSse = onAutoRefresh as ((ev: { data: string }) => void) | null;
    assert.ok(pushSse);

    // New daemon connects over SSE first (version 0, auto-refresh disabled)
    pushSse({
      data: JSON.stringify({
        enabled: false,
        interval_minutes: 0,
        running: false,
        last_run_at: "",
        next_run_at: "",
        last_error: "",
        instance_id: "daemon-boot-2",
        version: 0,
      }),
    });
    assert.equal(chip.textContent, "Auto: off");

    // In-flight /repos.json from the OLD pre-restart daemon resolves late:
    // must NOT overwrite or retire the live SSE daemon
    resolveDelayedRepos({
      ok: true,
      status: 200,
      json: async () => ({
        multi: false,
        hub: false,
        repos: [],
        auto_refresh: {
          enabled: true,
          interval_minutes: 10,
          running: false,
          last_run_at: "",
          next_run_at: "2026-12-14T12:10:00+00:00",
          last_error: "",
          instance_id: "daemon-boot-1",
          version: 42,
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(chip.textContent, "Auto: off");

    // Subsequent update on the live daemon applies cleanly
    pushSse({
      data: JSON.stringify({
        enabled: true,
        interval_minutes: 5,
        running: false,
        last_run_at: "",
        next_run_at: "2026-12-14T12:15:00+00:00",
        last_error: "",
        instance_id: "daemon-boot-2",
        version: 1,
      }),
    });
    assert.equal(chip.textContent, "Auto: 5m");

    // Another daemon restart (daemon-boot-3, version 0) resets version cleanly
    pushSse({
      data: JSON.stringify({
        enabled: false,
        interval_minutes: 0,
        running: false,
        last_run_at: "",
        next_run_at: "",
        last_error: "",
        instance_id: "daemon-boot-3",
        version: 0,
      }),
    });
    assert.equal(chip.textContent, "Auto: off");
    dom.window.close();
  });

  const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
    JSDOM: new (
      html: string,
      options?: { url?: string; runScripts?: string; beforeParse?: (window: Record<string, unknown>) => void },
    ) => { window: any };
  };
  const renderStatuspageTemplate = (): string => {
    const initialData = {
      generated_at: "2026-12-14T12:00:00Z",
      repo: "acme/demo",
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
      daemons: {
        pidash: { running: true, url: "http://127.0.0.1:19190", port: 19190, bind: "127.0.0.1" },
      },
    };
    return fs
      .readFileSync(path.resolve(import.meta.dirname, "../../../scripts/statuspage/statuspage.html"), "utf8")
      .replace("__TITLE__", "acme/demo — PR status")
      .replace("__FAVICON__", "")
      .replace("__SHARED_THEME_CSS__", "")
      .replace("__HEADING__", "acme/demo PR status")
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
  };

  it("places the auto-refresh chip after pidash-link in #status-meta-actions", () => {
    const dom = new JSDOM(renderStatuspageTemplate(), { url: "http://127.0.0.1:47145/" });
    const doc = dom.window.document;
    const actions = doc.getElementById("status-meta-actions");
    assert.ok(actions);
    assert.deepEqual(
      Array.from(actions.children as ArrayLike<{ id: string }>).map((el) => el.id),
      ["refresh", "pidash-link", "auto-refresh-status"],
    );
    for (const elId of ["pidash-link", "auto-refresh-status"]) {
      const el = doc.getElementById(elId);
      assert.ok(el);
      assert.match(el.getAttribute("style") ?? "", /display\s*:\s*none/);
    }
    dom.window.close();
  });

  it("normalizes shared CSS rules across header action chips", () => {
    const dom = new JSDOM(renderStatuspageTemplate(), { url: "http://127.0.0.1:47145/" });
    const doc = dom.window.document;
    const rules: any[] = [];
    for (const sheet of Array.from(doc.styleSheets as ArrayLike<{ cssRules: ArrayLike<any> }>)) {
      for (const rule of Array.from(sheet.cssRules)) rules.push(rule);
    }
    const shared = rules.filter((r) => r.selectorText === "#refresh, #pidash-link, .auto-refresh-chip");
    assert.equal(shared.length, 1);
    assert.equal(shared[0].style.display, "inline-flex");
    assert.equal(shared[0].style.alignItems, "center");
    assert.equal(shared[0].style.padding, "5px 10px");
    assert.equal(shared[0].style.borderRadius, "6px");
    assert.equal(shared[0].style.font, "600 12px/1.25 var(--mono)");
    for (const cls of ["active", "running", "error"]) {
      assert.ok(
        rules.some((r) => r.selectorText === `.auto-refresh-chip.${cls}`),
        `missing .auto-refresh-chip.${cls} rule`,
      );
    }
    dom.window.close();
  });

  it("reveals header action chips as inline-flex on runtime updates", async () => {
    let onAutoRefresh: ((ev: { data: string }) => void) | null = null;
    const dom = new JSDOM(renderStatuspageTemplate(), {
      url: "http://127.0.0.1:47145/",
      runScripts: "dangerously",
      beforeParse(window: Record<string, unknown>) {
        window.EventSource = class MockEventSource {
          readyState = 1;
          addEventListener(type: string, fn: (ev: { data: string }) => void) {
            if (type === "auto_refresh") onAutoRefresh = fn;
          }
          close() {}
        };
        (window.EventSource as any).CLOSED = 2;
        window.setInterval = () => 0;
        window.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const pidashLink = dom.window.document.getElementById("pidash-link");
    assert.ok(pidashLink);
    assert.equal(pidashLink.style.display, "inline-flex");
    assert.ok(String(pidashLink.getAttribute("href") ?? "").includes("127.0.0.1:19190"));

    const chip = dom.window.document.getElementById("auto-refresh-status");
    assert.ok(chip);
    const pushSse = onAutoRefresh as ((ev: { data: string }) => void) | null;
    assert.ok(pushSse);
    const push = (info: Record<string, unknown>) => pushSse({ data: JSON.stringify(info) });
    push({ enabled: true, interval_minutes: 10, running: false, last_error: "", version: 1 });
    assert.equal(chip.style.display, "inline-flex");
    assert.match(chip.className, /(^|\s)active(\s|$)/);
    push({ enabled: true, interval_minutes: 10, running: true, last_error: "", version: 2 });
    assert.match(chip.className, /(^|\s)running(\s|$)/);
    push({ enabled: true, interval_minutes: 10, running: false, last_error: "boom", version: 3 });
    assert.match(chip.className, /(^|\s)error(\s|$)/);
    dom.window.close();
  });

  function withTimeout<T>(promise: Promise<T>, label: string, timeoutMs = 2000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
      }, timeoutMs);
      promise.then(
        (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  function waitForInfoEvent(
    pi: ReturnType<typeof makeFakePi>["pi"],
    predicate: (data: any) => boolean,
    timeoutMs = 2000,
  ): Promise<any> {
    return withTimeout(
      new Promise((resolve) => {
        const listener = (data: any) => {
          if (!predicate(data)) return;
          resolve(data);
        };
        pi.events.on("statuspage:info", listener);
      }),
      "statuspage:info",
      timeoutMs,
    );
  }

  it("populates the TUI status slot when the daemon starts externally", async () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "external-start.lock");
    let running = false;

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 10,
      livenessPollMs: 0,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> =>
        running ? { ok: true, status: "ok", port, bind: "127.0.0.1", pid: process.pid, hub: true, repos: 1 } : null,
      registerRepoFn: async (port, _root, label) => ({
        ok: true,
        slug: slugifyRepoLabel(label),
        url: buildStatuspageRepoUrl(port, slugifyRepoLabel(label)),
      }),
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx, statuses } = makeFakeCtx("/workspace/acme-app");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      const initialCleared = waitForInfoEvent(pi, (d) => d === null);
      onStart({ reason: "resume" }, ctx);
      await initialCleared;
      assert.equal(statuses.get("9b-statuspage"), undefined);

      const started = waitForInfoEvent(pi, (d) => d?.port === 47145);
      running = true;
      fs.writeFileSync(
        lockfilePath,
        JSON.stringify({ pid: process.pid, port: 47145, bind: "127.0.0.1", hub: true }),
        "utf8",
      );
      const info = await started;

      assert.equal(info.port, 47145);
      assert.equal(info.slug, "acme-app");
      assert.equal(info.url, "http://127.0.0.1:47145/?repo=acme-app");
      assert.ok(String(statuses.get("9b-statuspage") ?? "").includes("http://127.0.0.1:47145/?repo=acme-app"));
    } finally {
      onShutdown();
    }
  });

  it("clears the TUI status slot when the daemon stops externally", async () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "external-stop.lock");
    fs.writeFileSync(
      lockfilePath,
      JSON.stringify({ pid: process.pid, port: 47145, bind: "127.0.0.1", hub: true }),
      "utf8",
    );
    let running = true;

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 10,
      livenessPollMs: 0,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> =>
        running ? { ok: true, status: "ok", port, bind: "127.0.0.1", pid: process.pid, hub: true, repos: 1 } : null,
      registerRepoFn: async (port, _root, label) => ({
        ok: true,
        slug: slugifyRepoLabel(label),
        url: buildStatuspageRepoUrl(port, slugifyRepoLabel(label)),
      }),
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx, statuses } = makeFakeCtx("/workspace/acme-app");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      const initialUp = waitForInfoEvent(pi, (d) => d?.port === 47145);
      onStart({ reason: "resume" }, ctx);
      await initialUp;
      assert.ok(statuses.get("9b-statuspage"));

      const stopped = waitForInfoEvent(pi, (d) => d === null);
      running = false;
      fs.unlinkSync(lockfilePath);
      const info = await stopped;

      assert.equal(info, null);
      assert.equal(statuses.get("9b-statuspage"), undefined);
    } finally {
      onShutdown();
    }
  });

  it("refreshes the TUI status slot URL when port or bind changes externally", async () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "external-rebind.lock");
    let current = { port: 47145, bind: "127.0.0.1" };
    fs.writeFileSync(
      lockfilePath,
      JSON.stringify({ pid: process.pid, port: current.port, bind: current.bind, hub: true }),
      "utf8",
    );

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 10,
      livenessPollMs: 0,
      probeHealthFn: async (port, host): Promise<StatuspageHealth | null> =>
        port === current.port && host === current.bind
          ? { ok: true, status: "ok", port, bind: current.bind, pid: process.pid, hub: true, repos: 1 }
          : null,
      registerRepoFn: async (port, _root, label) => ({
        ok: true,
        slug: slugifyRepoLabel(label),
        url: buildStatuspageRepoUrl(port, slugifyRepoLabel(label)),
      }),
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx, statuses } = makeFakeCtx("/workspace/acme-app");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      const initialUp = waitForInfoEvent(pi, (d) => d?.port === 47145);
      onStart({ reason: "resume" }, ctx);
      await initialUp;
      assert.ok(String(statuses.get("9b-statuspage") ?? "").includes("http://127.0.0.1:47145/?repo=acme-app"));

      const rebound = waitForInfoEvent(pi, (d) => d?.port === 47299);
      current = { port: 47299, bind: "127.0.0.2" };
      fs.writeFileSync(
        lockfilePath,
        JSON.stringify({ pid: process.pid, port: current.port, bind: current.bind, hub: true }),
        "utf8",
      );
      const info = await rebound;

      assert.equal(info.port, 47299);
      assert.equal(info.url, "http://127.0.0.2:47299/?repo=acme-app");
      assert.ok(String(statuses.get("9b-statuspage") ?? "").includes("http://127.0.0.2:47299/?repo=acme-app"));
    } finally {
      onShutdown();
    }
  });

  it("does not re-register the repo during unchanged liveness polls", async () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "noop-register.lock");
    fs.writeFileSync(
      lockfilePath,
      JSON.stringify({ pid: process.pid, port: 47145, bind: "127.0.0.1", hub: true }),
      "utf8",
    );
    let probeCalls = 0;
    let registerCalls = 0;
    let resolvePolled!: () => void;
    const polledEnough = new Promise<void>((r) => {
      resolvePolled = r;
    });

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 10,
      livenessPollMs: 15,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> => {
        probeCalls++;
        if (probeCalls >= 4) resolvePolled();
        return { ok: true, status: "ok", port, bind: "127.0.0.1", pid: process.pid, hub: true, repos: 1 };
      },
      registerRepoFn: async (port, _root, label) => {
        registerCalls++;
        return {
          ok: true,
          slug: slugifyRepoLabel(label),
          url: buildStatuspageRepoUrl(port, slugifyRepoLabel(label)),
        };
      },
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      onStart({ reason: "resume" }, ctx);
      await withTimeout(polledEnough, "unchanged liveness polls");
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(registerCalls, 1);
    } finally {
      onShutdown();
    }
  });

  it("does not re-emit statuspage:info during unchanged liveness polls", async () => {
    const { pi, handlers, emitted } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "noop-emit.lock");
    fs.writeFileSync(
      lockfilePath,
      JSON.stringify({ pid: process.pid, port: 47145, bind: "127.0.0.1", hub: true }),
      "utf8",
    );
    let probeCalls = 0;
    let resolvePolled!: () => void;
    const polledEnough = new Promise<void>((r) => {
      resolvePolled = r;
    });

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 10,
      livenessPollMs: 15,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> => {
        probeCalls++;
        if (probeCalls >= 4) resolvePolled();
        return { ok: true, status: "ok", port, bind: "127.0.0.1", pid: process.pid, hub: true, repos: 1 };
      },
      registerRepoFn: async (port, _root, label) => ({
        ok: true,
        slug: slugifyRepoLabel(label),
        url: buildStatuspageRepoUrl(port, slugifyRepoLabel(label)),
      }),
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      onStart({ reason: "resume" }, ctx);
      await withTimeout(polledEnough, "unchanged liveness polls");
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(emitted.filter((e) => e.name === "statuspage:info").length, 1);
    } finally {
      onShutdown();
    }
  });

  it("does not rewrite the TUI status slot during unchanged liveness polls", async () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "noop-slot.lock");
    fs.writeFileSync(
      lockfilePath,
      JSON.stringify({ pid: process.pid, port: 47145, bind: "127.0.0.1", hub: true }),
      "utf8",
    );
    let probeCalls = 0;
    let resolvePolled!: () => void;
    const polledEnough = new Promise<void>((r) => {
      resolvePolled = r;
    });

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 10,
      livenessPollMs: 15,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> => {
        probeCalls++;
        if (probeCalls >= 4) resolvePolled();
        return { ok: true, status: "ok", port, bind: "127.0.0.1", pid: process.pid, hub: true, repos: 1 };
      },
      registerRepoFn: async (port, _root, label) => ({
        ok: true,
        slug: slugifyRepoLabel(label),
        url: buildStatuspageRepoUrl(port, slugifyRepoLabel(label)),
      }),
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app");
    let statusWrites = 0;
    const origSetStatus = ctx.ui.setStatus;
    ctx.ui.setStatus = (key: string, text: string | undefined) => {
      statusWrites++;
      origSetStatus(key, text);
    };

    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      onStart({ reason: "resume" }, ctx);
      await withTimeout(polledEnough, "unchanged liveness polls");
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(statusWrites, 1);
    } finally {
      onShutdown();
    }
  });

  it("closes the lockfile watcher on session_shutdown", () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "shutdown-watcher.lock");
    let created = 0;
    let closed = 0;

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 250,
      livenessPollMs: 0,
      probeHealthFn: async () => null,
      watchDirFn: (dir, options, listener) => {
        created++;
        const real = fs.watch(dir, options, listener);
        const origClose = real.close.bind(real);
        real.close = () => {
          closed++;
          return origClose();
        };
        return real;
      },
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app");
    handlers.get("session_start")![0]({ reason: "resume" }, ctx);
    assert.equal(created, 1);
    assert.equal(closed, 0);

    handlers.get("session_shutdown")![0]();
    assert.equal(closed, 1);
  });

  it("clears a pending lockfile debounce timer on session_shutdown", () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "shutdown-debounce.lock");
    let watchListener!: (eventType: string, filename: string | Buffer | null) => void;

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 500,
      livenessPollMs: 0,
      probeHealthFn: async () => null,
      watchDirFn: (dir, options, listener) => {
        watchListener = listener;
        return fs.watch(dir, options, listener);
      },
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app");
    const createdTimers = new Set<ReturnType<typeof setTimeout>>();
    const clearedTimers = new Set<ReturnType<typeof setTimeout>>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    (globalThis as any).setTimeout = (...args: Parameters<typeof setTimeout>) => {
      const handle = origSetTimeout(...args);
      createdTimers.add(handle);
      return handle;
    };
    (globalThis as any).clearTimeout = (handle?: ReturnType<typeof setTimeout>) => {
      if (handle) clearedTimers.add(handle);
      return origClearTimeout(handle);
    };

    try {
      handlers.get("session_start")![0]({ reason: "resume" }, ctx);
      assert.ok(watchListener);
      watchListener("change", "shutdown-debounce.lock");
      assert.equal(createdTimers.size, 1);

      handlers.get("session_shutdown")![0]();
      for (const handle of createdTimers) {
        assert.equal(clearedTimers.has(handle), true);
      }
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it("clears the liveness poll interval on session_shutdown", () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "shutdown-interval.lock");

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 250,
      livenessPollMs: 1000,
      probeHealthFn: async () => null,
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app");
    const createdIntervals = new Set<ReturnType<typeof setInterval>>();
    const clearedIntervals = new Set<ReturnType<typeof setInterval>>();
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    (globalThis as any).setInterval = (...args: Parameters<typeof setInterval>) => {
      const handle = origSetInterval(...args);
      createdIntervals.add(handle);
      return handle;
    };
    (globalThis as any).clearInterval = (handle?: ReturnType<typeof setInterval>) => {
      if (handle) clearedIntervals.add(handle);
      return origClearInterval(handle);
    };

    try {
      handlers.get("session_start")![0]({ reason: "resume" }, ctx);
      assert.equal(createdIntervals.size, 1);

      handlers.get("session_shutdown")![0]();
      for (const handle of createdIntervals) {
        assert.equal(clearedIntervals.has(handle), true);
      }
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  it("retries repo registration on a subsequent poll after transient registration failure", async () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "retry-reg.lock");
    fs.writeFileSync(
      lockfilePath,
      JSON.stringify({ pid: process.pid, port: 47145, bind: "127.0.0.1", hub: true }),
      "utf8",
    );
    let attempts = 0;

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 5,
      livenessPollMs: 15,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> => ({
        ok: true,
        status: "ok",
        port,
        bind: "127.0.0.1",
        pid: process.pid,
        hub: true,
        repos: 1,
      }),
      registerRepoFn: async (port, _root, label) => {
        attempts++;
        if (attempts === 1) return { ok: false };
        return {
          ok: true,
          slug: slugifyRepoLabel(label),
          url: buildStatuspageRepoUrl(port, slugifyRepoLabel(label)),
        };
      },
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx, statuses } = makeFakeCtx("/workspace/acme-app");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      const recovered = waitForInfoEvent(pi, (d) => d?.slug === "acme-app");
      onStart({ reason: "resume" }, ctx);
      const info = await recovered;

      assert.equal(attempts, 2);
      assert.equal(info.url, "http://127.0.0.1:47145/?repo=acme-app");
      assert.ok(String(statuses.get("9b-statuspage") ?? "").includes("?repo=acme-app"));
    } finally {
      onShutdown();
    }
  });

  it("re-registers the repo when the daemon restarts on the same endpoint with a new pid", async () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "same-endpoint-pid.lock");
    let daemonPid = 41001;
    let registerCalls = 0;
    let resolveSecondRegister!: () => void;
    const secondRegisterDone = new Promise<void>((r) => {
      resolveSecondRegister = r;
    });
    fs.writeFileSync(
      lockfilePath,
      JSON.stringify({ pid: daemonPid, port: 47145, bind: "127.0.0.1", hub: true }),
      "utf8",
    );

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 10,
      livenessPollMs: 0,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> => ({
        ok: true,
        status: "ok",
        port,
        bind: "127.0.0.1",
        pid: daemonPid,
        hub: true,
        repos: 1,
      }),
      registerRepoFn: async (port, _root, label) => {
        registerCalls++;
        if (registerCalls >= 2) resolveSecondRegister();
        return {
          ok: true,
          slug: slugifyRepoLabel(label),
          url: buildStatuspageRepoUrl(port, slugifyRepoLabel(label)),
        };
      },
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      const initialUp = waitForInfoEvent(pi, (d) => d?.port === 47145);
      onStart({ reason: "resume" }, ctx);
      await initialUp;
      assert.equal(registerCalls, 1);

      daemonPid = 41002;
      fs.writeFileSync(
        lockfilePath,
        JSON.stringify({ pid: daemonPid, port: 47145, bind: "127.0.0.1", hub: true }),
        "utf8",
      );
      await withTimeout(secondRegisterDone, "re-registration after pid change");
      assert.equal(registerCalls, 2);
    } finally {
      onShutdown();
    }
  });

  it("discards stale external sync results superseded by a daemon restart", async () => {
    const { pi, commands, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "restart-race.lock");
    let runningPort: number | null = null;
    let resolveSlowRegister!: (val: { ok: boolean; slug?: string }) => void;
    let slowRegisterStarted!: () => void;
    const slowRegisterInFlight = new Promise<void>((r) => {
      slowRegisterStarted = r;
    });

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 10,
      livenessPollMs: 0,
      sleepFn: async () => {},
      probeHealthFn: async (port): Promise<StatuspageHealth | null> =>
        runningPort === port
          ? { ok: true, status: "ok", port, bind: "127.0.0.1", pid: 50000 + port, hub: true, repos: 1 }
          : null,
      spawnServerFn: (port) => {
        runningPort = port;
      },
      stopPidFn: () => {
        runningPort = null;
        return true;
      },
      waitReadyFn: async () => true,
      registerRepoFn: async (port, _root, label) => {
        if (port === 47145) {
          slowRegisterStarted();
          return new Promise((resolve) => {
            resolveSlowRegister = resolve;
          });
        }
        return { ok: true, slug: slugifyRepoLabel(label) };
      },
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx, statuses } = makeFakeCtx("/workspace/acme-app");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      const initialCleared = waitForInfoEvent(pi, (d) => d === null);
      onStart({ reason: "resume" }, ctx);
      await initialCleared;

      // External daemon starts on 47145; its registration stays in flight
      runningPort = 47145;
      fs.writeFileSync(
        lockfilePath,
        JSON.stringify({ pid: 97145, port: 47145, bind: "127.0.0.1", hub: true }),
        "utf8",
      );
      await withTimeout(slowRegisterInFlight, "in-flight external registration");

      // User changes port and restarts daemon before the stale registration resolves
      process.env.PI_STATUSPAGE_PORT = "47250";
      clearSettingsCache();
      await commands.get("statuspage").handler("restart", ctx);
      assert.ok(String(statuses.get("9b-statuspage") ?? "").includes("http://127.0.0.1:47250/?repo=acme-app"));

      // Stale registration resolves late — must NOT overwrite 47250 with 47145
      resolveSlowRegister({ ok: true, slug: "stale-slug" });
      await new Promise<void>((r) => setImmediate(r));
      assert.ok(String(statuses.get("9b-statuspage") ?? "").includes("http://127.0.0.1:47250/?repo=acme-app"));
    } finally {
      onShutdown();
    }
  });

  it("refuses to register repos against an untrusted remote bind IP", async () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "untrusted-bind.lock");
    const probedHosts: Array<string | undefined> = [];
    const registeredHosts: Array<string | undefined> = [];

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 10,
      livenessPollMs: 0,
      probeHealthFn: async (port, host): Promise<StatuspageHealth | null> => {
        probedHosts.push(host);
        if (host !== "127.0.0.1") return null;
        return {
          ok: true,
          status: "ok",
          port,
          bind: "203.0.113.50",
          pid: process.pid,
          hub: true,
          repos: 1,
        };
      },
      registerRepoFn: async (port, _root, label, host) => {
        registeredHosts.push(host);
        return {
          ok: true,
          slug: slugifyRepoLabel(label),
          url: buildStatuspageRepoUrl(port, slugifyRepoLabel(label), host),
        };
      },
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx, statuses } = makeFakeCtx("/workspace/acme-app");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      fs.writeFileSync(
        lockfilePath,
        JSON.stringify({ pid: process.pid, port: 47145, bind: "203.0.113.50", hub: true }),
        "utf8",
      );
      const synced = waitForInfoEvent(pi, (d) => d?.port === 47145);
      onStart({ reason: "resume" }, ctx);
      const info = await synced;

      assert.equal(probedHosts.includes("203.0.113.50"), false);
      assert.deepEqual(registeredHosts, ["127.0.0.1"]);
      assert.equal(info.url, "http://127.0.0.1:47145/?repo=acme-app");
      assert.equal(String(statuses.get("9b-statuspage") ?? "").includes("203.0.113.50"), false);
    } finally {
      onShutdown();
    }
  });

  it("skips external liveness sync for non-interactive RPC sessions", async () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "rpc-no-sync.lock");
    let probeCalls = 0;

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 5,
      livenessPollMs: 15,
      probeHealthFn: async (): Promise<StatuspageHealth | null> => {
        probeCalls++;
        return null;
      },
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app", "rpc");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      const initialDone = waitForInfoEvent(pi, (d) => d === null);
      onStart({ reason: "resume" }, ctx);
      await initialDone;
      const probesAfterInit = probeCalls;

      fs.writeFileSync(
        lockfilePath,
        JSON.stringify({ pid: process.pid, port: 47145, bind: "127.0.0.1", hub: true }),
        "utf8",
      );
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(probeCalls, probesAfterInit);
    } finally {
      onShutdown();
    }
  });

  it("falls back to liveness polling without throwing when lockfile directory is missing", async () => {
    const { pi, handlers } = makeFakePi();
    const lockfilePath = path.join(tmpDir, "missing-dir", "statuspage-server.lock");
    let running = false;

    registerStatuspage(pi, {
      lockfilePath,
      watchDebounceMs: 5,
      livenessPollMs: 15,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> =>
        running ? { ok: true, status: "ok", port, bind: "127.0.0.1", pid: process.pid, hub: true, repos: 1 } : null,
      registerRepoFn: async (port, _root, label) => ({
        ok: true,
        slug: slugifyRepoLabel(label),
        url: buildStatuspageRepoUrl(port, slugifyRepoLabel(label)),
      }),
      resolveRepoRootFn: () => "/workspace/acme-app",
    });

    const { ctx, statuses } = makeFakeCtx("/workspace/acme-app");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      const initialCleared = waitForInfoEvent(pi, (d) => d === null);
      assert.doesNotThrow(() => onStart({ reason: "resume" }, ctx));
      await initialCleared;

      const started = waitForInfoEvent(pi, (d) => d?.port === 47145);
      running = true;
      const info = await started;

      assert.equal(info.port, 47145);
      assert.ok(String(statuses.get("9b-statuspage") ?? "").includes("http://127.0.0.1:47145/?repo=acme-app"));
    } finally {
      onShutdown();
    }
  });

  it("binds the statuspage daemon to pi_ws_bind when statuspage_bind is unset", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "global-settings.json"),
      JSON.stringify({ statuspage_enable: true, pi_ws_bind: "0.0.0.0" }),
      "utf8",
    );
    clearSettingsCache();

    const { pi, handlers } = makeFakePi();
    let spawnedBind: string | undefined;
    let spawnedReadOnly: boolean | undefined;
    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "bind-sp.lock"),
      probeHealthFn: async () => null,
      waitReadyFn: async () => false,
      resolveRepoRootFn: (cwd) => cwd,
      spawnServerFn: (_port, _root, _lock, bind, _refresh, remoteReadOnly) => {
        spawnedBind = bind;
        spawnedReadOnly = remoteReadOnly;
      },
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app");
    handlers.get("session_start")![0]({ reason: "startup" }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(spawnedBind, "0.0.0.0");
    assert.equal(spawnedReadOnly, true);
  });

  it("prefers pi_ws_bind over legacy statuspage_bind", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "global-settings.json"),
      JSON.stringify({ statuspage_enable: true, pi_ws_bind: "0.0.0.0", statuspage_bind: "127.0.0.2" }),
      "utf8",
    );
    clearSettingsCache();

    const { pi, handlers } = makeFakePi();
    let spawnedBind: string | undefined;
    let spawnedReadOnly: boolean | undefined;
    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "bind-sp.lock"),
      probeHealthFn: async () => null,
      waitReadyFn: async () => false,
      resolveRepoRootFn: (cwd) => cwd,
      spawnServerFn: (_port, _root, _lock, bind, _refresh, remoteReadOnly) => {
        spawnedBind = bind;
        spawnedReadOnly = remoteReadOnly;
      },
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app");
    handlers.get("session_start")![0]({ reason: "startup" }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(spawnedBind, "0.0.0.0");
    assert.equal(spawnedReadOnly, true);
  });

  it("falls back to legacy statuspage_bind when pi_ws_bind is absent", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "global-settings.json"),
      JSON.stringify({ statuspage_enable: true, statuspage_bind: "0.0.0.0" }),
      "utf8",
    );
    clearSettingsCache();

    const { pi, handlers } = makeFakePi();
    let spawnedBind: string | undefined;
    let spawnedReadOnly: boolean | undefined;
    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "bind-sp.lock"),
      probeHealthFn: async () => null,
      waitReadyFn: async () => false,
      resolveRepoRootFn: (cwd) => cwd,
      spawnServerFn: (_port, _root, _lock, bind, _refresh, remoteReadOnly) => {
        spawnedBind = bind;
        spawnedReadOnly = remoteReadOnly;
      },
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app");
    handlers.get("session_start")![0]({ reason: "startup" }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(spawnedBind, "0.0.0.0");
    assert.equal(spawnedReadOnly, false);
  });

  it("honors an explicit loopback pi_ws_bind over legacy statuspage_bind", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "global-settings.json"),
      JSON.stringify({ statuspage_enable: true, pi_ws_bind: "127.0.0.1", statuspage_bind: "0.0.0.0" }),
      "utf8",
    );
    clearSettingsCache();

    const { pi, handlers } = makeFakePi();
    let spawnedBind: string | undefined;
    let spawnedReadOnly: boolean | undefined;
    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "bind-sp.lock"),
      probeHealthFn: async () => null,
      waitReadyFn: async () => false,
      resolveRepoRootFn: (cwd) => cwd,
      spawnServerFn: (_port, _root, _lock, bind, _refresh, remoteReadOnly) => {
        spawnedBind = bind;
        spawnedReadOnly = remoteReadOnly;
      },
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app");
    handlers.get("session_start")![0]({ reason: "startup" }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(spawnedBind, "127.0.0.1");
    assert.equal(spawnedReadOnly, true);
  });

  it("rebinds a running loopback statuspage when pi_ws_bind is non-loopback", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "global-settings.json"),
      JSON.stringify({ statuspage_enable: true, pi_ws_bind: "0.0.0.0" }),
      "utf8",
    );
    clearSettingsCache();

    const { pi, handlers } = makeFakePi();
    let stopped = false;
    let stoppedPid: number | null = null;
    let spawnedBind: string | undefined;
    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "bind-sp.lock"),
      sleepFn: async () => {},
      probeHealthFn: async (port): Promise<StatuspageHealth | null> =>
        stopped
          ? null
          : { ok: true, status: "ok", port, bind: "127.0.0.1", pid: 4242, hub: true, repos: 0 },
      stopPidFn: (pid) => {
        stopped = true;
        stoppedPid = pid;
        return true;
      },
      waitReadyFn: async () => false,
      resolveRepoRootFn: (cwd) => cwd,
      spawnServerFn: (_port, _root, _lock, bind) => {
        spawnedBind = bind;
      },
    });

    const { ctx } = makeFakeCtx("/workspace/acme-app");
    handlers.get("session_start")![0]({ reason: "startup" }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(stoppedPid, 4242);
    assert.equal(spawnedBind, "0.0.0.0");
  });

  it("resolves the remote hub statuspage host from pi_ws_remote_url", () => {
    assert.deepEqual(resolveRemoteHubHttpTarget("ws://10.20.30.198:19190/ws/peer"), {
      host: "10.20.30.198",
      port: 19190,
      secure: false,
    });
    const target = resolveRemoteStatuspageTarget("ws://10.20.30.198:19190/ws/peer", 47145);
    assert.deepEqual(target, {
      host: "10.20.30.198",
      port: 47145,
      url: "http://10.20.30.198:47145",
    });
    assert.equal(resolveRemoteStatuspageTarget("ftp://10.20.30.198/ws/peer", 47145), null);
    assert.equal(resolveRemoteStatuspageTarget("not a url", 47145), null);
  });

  it("discovers the ports of the hub's other pages from pi-ws-server health", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", service: "pi-ws-server", statuspagePort: 47999, pidiffPort: 70000 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const hub = { host: "127.0.0.1", port, secure: false };
      assert.equal(await fetchHubPort("statuspagePort", hub), 47999);
      assert.equal(await fetchHubPort("pidiffPort", hub), null, "not a port");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("uses the address of a hub with a name, because the pages of its machine refuse names", async () => {
    const find = (async (_host: string, { family }: { family: number }) => {
      if (family === 4) throw new Error("no IPv4 address");
      return { address: "2001:db8::10", family };
    }) as unknown as typeof import("node:dns/promises").lookup;
    assert.equal(await resolveHubAddress("hub.example.com", find), "2001:db8::10");
    assert.equal(await resolveHubAddress("192.0.2.10", find), "192.0.2.10");
  });

  it("finds the repo that the hub lists for this session", () => {
    const repos = [
      { slug: "other", remote_session_ids: ["s-other"] },
      { slug: "example-repo-build-host", remote_session_ids: ["s-1", "s-2"] },
    ];
    assert.equal(resolveRegisteredStatuspageSlug(repos, "s-2"), "example-repo-build-host");
  });

  it("does not take a repo that the hub does not list for this session", () => {
    assert.equal(resolveRegisteredStatuspageSlug([{ slug: "example-repo", remote_session_ids: [] }], "s-1"), null);
  });

  it("renders the remote hub statuspage link without spawning a local daemon", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "global-settings.json"),
      JSON.stringify({
        statuspage_enable: true,
        statuspage_port: 47145,
        pi_ws_remote_url: "ws://10.20.30.198:19190/ws/peer",
      }),
      "utf8",
    );
    clearSettingsCache();

    const { pi, handlers, emitted } = makeFakePi();
    const probeCalls: Array<{ port: number; host?: string }> = [];
    const repoCalls: Array<{ port: number; host?: string }> = [];
    const discoveryCalls: Array<{ host: string; hubPort: number; secure: boolean }> = [];
    let spawned = 0;
    let registered = 0;

    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "remote-sp.lock"),
      livenessPollMs: 0,
      fetchRemoteStatuspagePortFn: async (host, hubPort, secure) => {
        discoveryCalls.push({ host, hubPort, secure });
        return 47999;
      },
      probeHealthFn: async (port, host): Promise<StatuspageHealth | null> => {
        probeCalls.push({ port, host });
        return { ok: true, status: "ok", port, pid: 4242, hub: true, repos: 1 };
      },
      fetchStatuspageReposFn: async (port, host) => {
        repoCalls.push({ port, host });
        return [{ slug: "custom-label", remote_session_ids: ["s-1"] }];
      },
      resolveRepoRootFn: () => "/home/dev/example-repo",
      spawnServerFn: () => {
        spawned++;
      },
      registerRepoFn: async () => {
        registered++;
        return { ok: true, slug: "docker-compose" };
      },
    });

    const { ctx, statuses } = makeFakeCtx("/home/dev/example-repo");
    ctx.sessionManager = { getSessionId: () => "s-1" };
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      const infoPromise = waitForInfoEvent(pi, (d) => d?.slug === "custom-label");
      onStart({ reason: "startup" }, ctx);
      const info = await infoPromise;

      assert.equal(info.url, "http://10.20.30.198:47999/?repo=custom-label");
      assert.deepEqual(discoveryCalls, [{ host: "10.20.30.198", hubPort: 19190, secure: false }]);
      assert.deepEqual(probeCalls, [{ port: 47999, host: "10.20.30.198" }]);
      assert.deepEqual(repoCalls, [{ port: 47999, host: "10.20.30.198" }]);
      assert.equal(spawned, 0);
      assert.equal(registered, 0);
      assert.ok(
        String(statuses.get("9b-statuspage") ?? "").includes(
          "http://10.20.30.198:47999/?repo=custom-label",
        ),
      );
      assert.ok(
        emitted.some(
          (e) =>
            e.name === "statuspage:info" &&
            (e.data as any)?.url === "http://10.20.30.198:47999/?repo=custom-label",
        ),
      );
    } finally {
      onShutdown();
    }
  });

  it("links the remote hub root when the current repo is not registered", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "global-settings.json"),
      JSON.stringify({
        statuspage_enable: true,
        statuspage_port: 47145,
        pi_ws_remote_url: "ws://10.20.30.198:19190/ws/peer",
      }),
      "utf8",
    );
    clearSettingsCache();

    const { pi, handlers } = makeFakePi();
    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "remote-sp.lock"),
      livenessPollMs: 0,
      fetchRemoteStatuspagePortFn: async () => 47145,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> => ({
        ok: true,
        status: "ok",
        port,
        pid: 4242,
        hub: true,
        repos: 0,
      }),
      fetchStatuspageReposFn: async () => [],
      resolveRepoRootFn: () => "/home/dev/docker-compose",
    });

    const { ctx, statuses } = makeFakeCtx("/home/dev/docker-compose");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      const infoPromise = waitForInfoEvent(pi, (d) => d?.port === 47145);
      onStart({ reason: "startup" }, ctx);
      const info = await infoPromise;

      assert.equal(info.slug, null);
      assert.equal(info.url, "http://10.20.30.198:47145");
      assert.ok(String(statuses.get("9b-statuspage") ?? "").includes("http://10.20.30.198:47145"));
    } finally {
      onShutdown();
    }
  });

  it("keeps the remote status link when pi_ws_bind changes", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "global-settings.json"),
      JSON.stringify({
        statuspage_enable: true,
        statuspage_port: 47145,
        pi_ws_bind: "0.0.0.0",
        pi_ws_remote_url: "ws://10.20.30.198:19190/ws/peer",
      }),
      "utf8",
    );
    clearSettingsCache();

    const { pi, handlers } = makeFakePi();
    let probes = 0;
    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "remote-sp.lock"),
      livenessPollMs: 0,
      settingsDebounceMs: 0,
      fetchRemoteStatuspagePortFn: async () => 47145,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> => {
        probes++;
        return { ok: true, status: "ok", port, pid: 4242, hub: true, repos: 0 };
      },
      fetchStatuspageReposFn: async () => [],
      resolveRepoRootFn: () => "/home/dev/docker-compose",
    });

    const { ctx, statuses } = makeFakeCtx("/home/dev/docker-compose");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      const up = waitForInfoEvent(pi, (d) => d?.port === 47145);
      onStart({ reason: "startup" }, ctx);
      await up;
      assert.ok(statuses.get("9b-statuspage"));
      const probesBefore = probes;

      pi.events.emit("orchestrator:settings-changed", {
        key: "pi_ws_bind",
        cwd: "/home/dev/docker-compose",
      });
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.ok(probes > probesBefore, "expected an immediate remote statuspage re-probe");
      assert.ok(statuses.get("9b-statuspage"));
    } finally {
      onShutdown();
    }
  });

  it("clears the remote hub statuspage link when the hub statuspage becomes unreachable", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "global-settings.json"),
      JSON.stringify({
        statuspage_enable: true,
        statuspage_port: 47145,
        pi_ws_remote_url: "ws://10.20.30.198:19190/ws/peer",
      }),
      "utf8",
    );
    clearSettingsCache();

    const { pi, handlers } = makeFakePi();
    let healthy = true;
    registerStatuspage(pi, {
      lockfilePath: path.join(tmpDir, "remote-sp.lock"),
      livenessPollMs: 10,
      fetchRemoteStatuspagePortFn: async () => 47145,
      probeHealthFn: async (port): Promise<StatuspageHealth | null> =>
        healthy ? { ok: true, status: "ok", port, pid: 4242, hub: true, repos: 0 } : null,
      fetchStatuspageReposFn: async () => [],
      resolveRepoRootFn: () => "/home/dev/docker-compose",
    });

    const { ctx, statuses } = makeFakeCtx("/home/dev/docker-compose");
    const onStart = handlers.get("session_start")![0];
    const onShutdown = handlers.get("session_shutdown")![0];
    try {
      const up = waitForInfoEvent(pi, (d) => d?.port === 47145);
      onStart({ reason: "startup" }, ctx);
      await up;
      assert.ok(statuses.get("9b-statuspage"));

      const cleared = waitForInfoEvent(pi, (d) => d === null);
      healthy = false;
      await cleared;
      assert.equal(statuses.get("9b-statuspage"), undefined);
    } finally {
      onShutdown();
    }
  });
});
