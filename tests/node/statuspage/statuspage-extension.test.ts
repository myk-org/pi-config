import assert from "node:assert/strict";
import childProcess from "node:child_process";
import * as fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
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
import { fetchHubPort, resolveRemoteHubHttpTarget } from "../../../extensions/shared/hub-http.ts";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
  tryResolveMainCheckoutRoot,
} from "../../../extensions/orchestrator/project-settings.ts";
import { stubHttpRequests } from "../helpers/hub-without-port.ts";
import { useMemoryFileSystem } from "../helpers/memory-file-system.ts";

// A machine without network addresses of its own.
os.networkInterfaces = () => ({});
useMemoryFileSystem();

/** `git` that knows these folders and their common git folder. It fails everywhere else, like the real one. */
function fakeGit(t: any, commonDirs: Record<string, string>): void {
  t.mock.method(childProcess, "execFileSync", (program: string, args: string[], { cwd }: { cwd: string }) => {
    const commonDir = program === "git" && args[0] === "rev-parse" && args.at(-1) === "--git-common-dir" && commonDirs[cwd];
    if (!commonDir) throw Object.assign(new Error("fatal: not a git repository"), { status: 128 });
    return `${commonDir}\n`;
  });
  syncBuiltinESMExports();
}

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
  let origEnvPort: string | undefined;
  let origEnvRemoteUrl: string | undefined;
  let origEnvWsBind: string | undefined;
  let origSubagent: string | undefined;
  let origSupervisedPeer: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-ext-test-"));
    origEnvPort = process.env.PI_STATUSPAGE_PORT;
    origEnvRemoteUrl = process.env.PI_WS_REMOTE_URL;
    origEnvWsBind = process.env.PI_WS_BIND;
    origSubagent = process.env.PI_SUBAGENT_CHILD;
    origSupervisedPeer = process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_STATUSPAGE_PORT;
    delete process.env.PI_WS_REMOTE_URL;
    delete process.env.PI_WS_BIND;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    setGlobalSettingsPath(path.join(tmpDir, "global-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    if (origEnvPort === undefined) delete process.env.PI_STATUSPAGE_PORT;
    else process.env.PI_STATUSPAGE_PORT = origEnvPort;
    if (origEnvRemoteUrl === undefined) delete process.env.PI_WS_REMOTE_URL;
    else process.env.PI_WS_REMOTE_URL = origEnvRemoteUrl;
    if (origEnvWsBind === undefined) delete process.env.PI_WS_BIND;
    else process.env.PI_WS_BIND = origEnvWsBind;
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

  it("skips auto-registering inside temp directories even with .git", async (t) => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-tmp-git-"));
    try {
      fakeGit(t, { [tmpRepo]: path.join(tmpRepo, ".git") });
      assert.equal(isInsideTempDir(tmpRepo), true);
      assert.equal(findGitRepoRoot(tmpRepo), path.resolve(tmpRepo));

      const { pi, handlers } = makeFakePi();
      const registered: string[] = [];

      registerStatuspage(pi, {
        lockfilePath: path.join(tmpDir, "sp.lock"),
        probeHealthFn: async (port) => ({ ok: true, status: "ok", port, pid: 100, hub: true, repos: 1 }),
        registerRepoFn: async (_port, root) => {
          registered.push(root);
          return { ok: true, slug: slugifyRepoLabel(path.basename(root)) };
        },
      });

      handlers.get("session_start")![0]({ reason: "startup" }, makeFakeCtx(tmpRepo).ctx);
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(registered, []);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("classifies temp roots, rejects empty .git, resolves linked worktrees and freshly inited repos", (t) => {
    assert.equal(isInsideTempDir("/workspace/real-project"), false);
    assert.equal(isInsideTempDir("/tmp-other/real-project"), false);
    assert.equal(isInsideTempDir("/tmp/ephemeral-project"), true);

    const fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-fake-git-"));
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "statuspage-wt-test-"));
    const commonDirs: Record<string, string> = {};
    fakeGit(t, commonDirs);
    try {
      fs.mkdirSync(path.join(fakeRepo, ".git"));
      assert.equal(findGitRepoRoot(fakeRepo), null);

      const freshDir = path.join(tmpDir, "freshly-inited");
      fs.mkdirSync(freshDir);
      assert.equal(tryResolveMainCheckoutRoot(freshDir), null);
      commonDirs[freshDir] = path.join(freshDir, ".git");
      assert.equal(findGitRepoRoot(freshDir), fs.realpathSync(freshDir));

      const mainRepo = path.join(base, "main-repo");
      const wtDir = path.join(base, "linked-wt");
      fs.mkdirSync(wtDir);
      commonDirs[wtDir] = path.join(mainRepo, ".git");
      assert.equal(findGitRepoRoot(wtDir), path.resolve(mainRepo));
    } finally {
      fs.rmSync(fakeRepo, { recursive: true, force: true });
      fs.rmSync(base, { recursive: true, force: true });
    }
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
      probeHealthFn: async (port): Promise<StatuspageHealth | null> =>
        runningPort === port
          ? { ok: true, status: "ok", port, bind: "127.0.0.1", pid: 50000 + port, hub: true, repos: 1 }
          : null,
      controlFn: async () => {
        runningPort = Number(process.env.PI_STATUSPAGE_PORT);
        return null;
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

  it("discovers the ports of the hub's other pages from pi-ws-server health", async (t) => {
    t.mock.method(http, "get", (options: any, onResponse: any) => http.request(options, onResponse).end());
    t.after(stubHttpRequests(t.mock, (req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", service: "pi-ws-server", statuspagePort: 47999, pidiffPort: 70000 }));
        return;
      }
      res.writeHead(404);
      res.end();
    }));
    const hub = { host: "192.0.2.10", port: 19190, secure: false };
    assert.equal(await fetchHubPort("statuspagePort", hub), 47999);
    assert.equal(await fetchHubPort("pidiffPort", hub), null, "not a port");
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

  it("renders the remote hub statuspage link and asks nothing of a local hub", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "global-settings.json"),
      JSON.stringify({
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
    const asked: string[] = [];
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
      controlFn: async (action) => {
        asked.push(action);
        return null;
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
      assert.deepEqual(asked, []);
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
});
