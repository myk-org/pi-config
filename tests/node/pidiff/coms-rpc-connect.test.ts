/**
 * Supervised COMS RPC peer attach-only pidiff lifecycle, shared-repo lockfile discovery,
 * and `ws-hub` `diff.*` RPC handler registration (#1501, #1892).
 */
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPidiffConnectableCtx, registerPidiff } from "../../../extensions/pidiff/pidiff.ts";
import { setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { createRepoCheckoutMatcher, isSameGitRepoCheckout } from "../../../scripts/pidiff-git-diff.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

function createHarness() {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void> | void>();
  const events = new EventEmitter();
  const sentMessages: string[] = [];
  const pi = {
    events,
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand: (name: string, opts: { handler: (args: string, ctx: unknown) => Promise<void> | void }) => {
      commands.set(name, opts.handler);
    },
    sendUserMessage: (msg: string) => {
      sentMessages.push(msg);
    },
  } as unknown as ExtensionAPI;
  const emitPi = (name: string, event: unknown, ctx: unknown) => {
    for (const h of handlers.get(name) ?? []) h(event, ctx);
  };
  return { pi, events, emitPi, commands, sentMessages };
}

function makeCtx(mode: string, cwd: string, overrides: Record<string, unknown> = {}) {
  return {
    mode,
    hasUI: mode === "tui",
    cwd,
    model: null,
    sessionManager: { getEntries: () => [], getSessionFile: () => "" },
    ...overrides,
  };
}

function restoreEnv(key: string, prev: string | undefined): void {
  if (prev === undefined) delete process.env[key];
  else process.env[key] = prev;
}

async function listenHttp(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("expected tcp address");
  return addr.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function initGitRepo(dir: string, branch = "main"): void {
  execFileSync("git", ["init", "-b", branch], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
  writeFileSync(join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore", env: isolatedGitEnv() });
}

describe("isPidiffConnectableCtx (#1501)", () => {
  it("accepts interactive tui and supervised rpc, rejects unsupervised rpc/subagent/print/json/stale", () => {
    assert.equal(isPidiffConnectableCtx(makeCtx("tui", "/repo"), {}), true);
    assert.equal(isPidiffConnectableCtx(makeCtx("rpc", "/repo"), { PI_COMS_SUPERVISED_PEER: "1" }), true);
    assert.equal(isPidiffConnectableCtx(makeCtx("rpc", "/repo"), {}), false);
    assert.equal(
      isPidiffConnectableCtx(makeCtx("rpc", "/repo"), { PI_SUBAGENT_CHILD: "1", PI_COMS_SUPERVISED_PEER: "1" }),
      false,
    );
    assert.equal(isPidiffConnectableCtx(makeCtx("print", "/repo"), { PI_COMS_SUPERVISED_PEER: "1" }), false);
    assert.equal(isPidiffConnectableCtx(makeCtx("json", "/repo"), { PI_COMS_SUPERVISED_PEER: "1" }), false);
    const staleCtx = {
      get mode() {
        throw new Error("Context is no longer active");
      },
    };
    assert.equal(isPidiffConnectableCtx(null, { PI_COMS_SUPERVISED_PEER: "1" }), false);
    assert.equal(isPidiffConnectableCtx(staleCtx, { PI_COMS_SUPERVISED_PEER: "1" }), false);
  });
});

describe("registerPidiff supervised COMS RPC attach-only lifecycle (#1501, #1892)", () => {
  it("registers diff.* RPC handlers on ws-hub bus and emits diff-viewer:port for linked worktree peer without creating .pi/run", async () => {
    const dir = makeTempDir("pidiff-rpc-wt-");
    const repoDir = join(dir, "repo");
    const wtDir = join(dir, "wt-peer");
    const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    const { pi, events, emitPi } = createHarness();
    const ctx = makeCtx("rpc", wtDir);
    const registeredMethods: string[] = [];

    try {
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir, "main");
      execFileSync("git", ["worktree", "add", "-b", "feat/wt-peer", wtDir], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });

      const port = await listenHttp(server);
      mkdirSync(join(repoDir, ".pi", "run"), { recursive: true });
      writeFileSync(join(repoDir, ".pi", "run", "pidiff.port"), String(port));
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidiff_enable: true }));
      setGlobalSettingsPath(join(dir, "settings.json"));
      delete process.env.PI_SUBAGENT_CHILD;
      process.env.PI_COMS_SUPERVISED_PEER = "1";

      events.on("ws-hub:register-rpc", (reg: any) => {
        if (reg?.domain === "diff") registeredMethods.push(reg.method);
      });
      const emittedPort = new Promise<unknown>((resolve) => {
        events.once("diff-viewer:port", (p) => resolve(p));
      });

      registerPidiff(pi, { reconnectPollIntervalMs: 50 });
      emitPi("session_start", { reason: "startup" }, ctx);

      assert.equal(await emittedPort, port);
      assert.equal(existsSync(join(wtDir, ".pi", "run")), false);
      for (const m of ["diff.status", "diff.changes", "diff.file", "diff.worktrees", "diff.commits", "diff.review"]) {
        assert.ok(registeredMethods.includes(m), `expected ${m} registered`);
      }
    } finally {
      emitPi("session_shutdown", {}, ctx);
      await closeServer(server);
      setGlobalSettingsPath(null);
      restoreEnv("PI_SUBAGENT_CHILD", prevChild);
      restoreEnv("PI_COMS_SUPERVISED_PEER", prevSupervised);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rebinds supervised rpc peer to new repository port on session_start repo change", async () => {
    const dir = makeTempDir("pidiff-rpc-repo-switch-");
    const repoA = join(dir, "repo-a");
    const repoB = join(dir, "repo-b");
    const serverA = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const serverB = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    const { pi, events, emitPi } = createHarness();
    const ctxA = makeCtx("rpc", repoA);
    const ctxB = makeCtx("rpc", repoB);
    const emittedPorts: number[] = [];

    try {
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });
      initGitRepo(repoA, "branch-a");
      initGitRepo(repoB, "branch-b");

      const portA = await listenHttp(serverA);
      const portB = await listenHttp(serverB);
      mkdirSync(join(repoA, ".pi", "run"), { recursive: true });
      writeFileSync(join(repoA, ".pi", "run", "pidiff.port"), String(portA));
      mkdirSync(join(repoB, ".pi", "run"), { recursive: true });
      writeFileSync(join(repoB, ".pi", "run", "pidiff.port"), String(portB));
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidiff_enable: true }));
      setGlobalSettingsPath(join(dir, "settings.json"));
      delete process.env.PI_SUBAGENT_CHILD;
      process.env.PI_COMS_SUPERVISED_PEER = "1";

      events.on("diff-viewer:port", (p: unknown) => {
        if (typeof p === "number") emittedPorts.push(p);
      });

      registerPidiff(pi, { reconnectPollIntervalMs: 50 });
      emitPi("session_start", { reason: "startup" }, ctxA);
      await new Promise((r) => setTimeout(r, 80));
      emitPi("session_start", { reason: "resume" }, ctxB);
      await new Promise((r) => setTimeout(r, 80));

      assert.deepEqual(emittedPorts.slice(-2), [portA, portB]);
    } finally {
      emitPi("session_shutdown", {}, ctxB);
      await closeServer(serverA);
      await closeServer(serverB);
      setGlobalSettingsPath(null);
      restoreEnv("PI_SUBAGENT_CHILD", prevChild);
      restoreEnv("PI_COMS_SUPERVISED_PEER", prevSupervised);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips auto-spawn for supervised rpc peer and excludes subagent/print/json/unsupervised-rpc modes", async () => {
    const dir = makeTempDir("pidiff-rpc-excl-");
    const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    try {
      initGitRepo(dir, "main");
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidiff_enable: true }));
      setGlobalSettingsPath(join(dir, "settings.json"));

      // Supervised peer without running daemon does not spawn
      delete process.env.PI_SUBAGENT_CHILD;
      process.env.PI_COMS_SUPERVISED_PEER = "1";
      const h1 = createHarness();
      let emitted = 0;
      h1.events.on("diff-viewer:port", () => { emitted++; });
      registerPidiff(h1.pi, { reconnectPollIntervalMs: 50 });
      h1.emitPi("session_start", { reason: "startup" }, makeCtx("rpc", dir));
      await new Promise((r) => setTimeout(r, 100));
      h1.emitPi("session_shutdown", {}, makeCtx("rpc", dir));
      assert.equal(emitted, 0);
      assert.equal(existsSync(join(dir, ".pi", "run", "pidiff.port")), false);

      // Excluded modes do not emit diff-viewer:port even when daemon is running
      const port = await listenHttp(server);
      mkdirSync(join(dir, ".pi", "run"), { recursive: true });
      writeFileSync(join(dir, ".pi", "run", "pidiff.port"), String(port));

      for (const [mode, child, sup] of [
        ["rpc", "1", "1"],
        ["print", "", "1"],
        ["json", "", "1"],
        ["rpc", "", ""],
      ] as const) {
        if (child) process.env.PI_SUBAGENT_CHILD = child;
        else delete process.env.PI_SUBAGENT_CHILD;
        if (sup) process.env.PI_COMS_SUPERVISED_PEER = sup;
        else delete process.env.PI_COMS_SUPERVISED_PEER;

        const h = createHarness();
        let gotPort = false;
        h.events.on("diff-viewer:port", () => { gotPort = true; });
        registerPidiff(h.pi, { reconnectPollIntervalMs: 50 });
        h.emitPi("session_start", { reason: "startup" }, makeCtx(mode, dir));
        await new Promise((r) => setTimeout(r, 60));
        h.emitPi("session_shutdown", {}, makeCtx(mode, dir));
        assert.equal(gotPort, false, `mode=${mode} child=${child} sup=${sup} must be excluded`);
      }
    } finally {
      await closeServer(server);
      setGlobalSettingsPath(null);
      restoreEnv("PI_SUBAGENT_CHILD", prevChild);
      restoreEnv("PI_COMS_SUPERVISED_PEER", prevSupervised);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("supervised RPC daemon management guards (#1501)", () => {
  type PidiffActionExec = (
    action: string,
    c: unknown,
  ) => Promise<{ ok: boolean; abortedByGuard?: boolean; port?: number | null; running?: boolean }>;

  function capturePidiffExecutor(events: EventEmitter): { current: PidiffActionExec | null } {
    const holder: { current: PidiffActionExec | null } = { current: null };
    events.on("daemon:register-handler", (data: any) => {
      if (data?.name === "pidiff") holder.current = data.execute as PidiffActionExec;
    });
    return holder;
  }

  it("blocks start/stop/restart from supervised rpc peer without touching lockfiles and allows status", async () => {
    const dir = makeTempDir("pidiff-rpc-guard-");
    const repoDir = join(dir, "repo");
    const wtDir = join(dir, "wt-peer");
    const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    const { pi, events, emitPi } = createHarness();
    const ctx = makeCtx("rpc", wtDir);
    const executor = capturePidiffExecutor(events);

    try {
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir, "main");
      execFileSync("git", ["worktree", "add", "-b", "feat/wt-guard", wtDir], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
      const port = await listenHttp(server);
      mkdirSync(join(repoDir, ".pi", "run"), { recursive: true });
      writeFileSync(join(repoDir, ".pi", "run", "pidiff.port"), String(port));
      writeFileSync(join(repoDir, ".pi", "run", "pidiff.pid"), "999999");
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidiff_enable: true }));
      setGlobalSettingsPath(join(dir, "settings.json"));
      delete process.env.PI_SUBAGENT_CHILD;
      process.env.PI_COMS_SUPERVISED_PEER = "1";

      registerPidiff(pi, { reconnectPollIntervalMs: 50 });
      emitPi("session_start", { reason: "startup" }, ctx);
      assert.ok(executor.current, "pidiff daemon handler should register");

      for (const blocked of ["start", "stop", "restart"] as const) {
        const res = await executor.current(blocked, ctx);
        assert.equal(res.ok, false);
        assert.equal(res.abortedByGuard, true);
      }
      assert.equal(existsSync(join(repoDir, ".pi", "run", "pidiff.port")), true);
      assert.equal(existsSync(join(repoDir, ".pi", "run", "pidiff.pid")), true);

      const statusRes = await executor.current("status", ctx);
      assert.equal(statusRes.ok, true);
      assert.equal(statusRes.port, port);
      assert.equal(statusRes.running, true);
    } finally {
      emitPi("session_shutdown", {}, ctx);
      await closeServer(server);
      setGlobalSettingsPath(null);
      restoreEnv("PI_SUBAGENT_CHILD", prevChild);
      restoreEnv("PI_COMS_SUPERVISED_PEER", prevSupervised);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("isSameGitRepoCheckout & createRepoCheckoutMatcher (#1501)", () => {
  it("matches exact checkout and linked worktree, rejects unrelated repo, and deduplicates concurrent async lookups", async () => {
    const dir = makeTempDir("pidiff-matcher-");
    const repoA = join(dir, "repo-a");
    const repoB = join(dir, "repo-b");
    const wtA = join(dir, "wt-a");
    try {
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });
      initGitRepo(repoA, "main");
      initGitRepo(repoB, "main");
      execFileSync("git", ["worktree", "add", "-b", "feat/wt-a", wtA], { cwd: repoA, stdio: "ignore", env: isolatedGitEnv() });

      assert.equal(isSameGitRepoCheckout(repoA, repoA), true);
      assert.equal(isSameGitRepoCheckout(repoA, wtA), true);
      assert.equal(isSameGitRepoCheckout(repoA, repoB), false);

      let candidateCalls = 0;
      const matcher = createRepoCheckoutMatcher("/repo/main", () => "git", async (_bin, cwd) => {
        if (cwd === "/repo/main") return "/repo/main/.git";
        candidateCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return "/repo/main/.git";
      });
      const [a, b] = await Promise.all([matcher.matchesAsync("/repo/wt-1"), matcher.matchesAsync("/repo/wt-1")]);
      assert.equal(a, true);
      assert.equal(b, true);
      assert.equal(candidateCalls, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("repository switch during in-flight pidiff spawn (#1501)", () => {
  it("isolates pending tui spawn when switching repositories before port resolves or during waitReady", async () => {
    const dir = makeTempDir("pidiff-switch-spawn-");
    const repoA = join(dir, "repo-a");
    const repoB = join(dir, "repo-b");
    const serverB = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    const { pi, events, emitPi } = createHarness();
    const ctxA = makeCtx("tui", repoA, { ui: { setStatus: () => {}, theme: { fg: (_c: string, s: string) => s } } });
    const ctxB = makeCtx("tui", repoB, { ui: { setStatus: () => {}, theme: { fg: (_c: string, s: string) => s } } });

    let resolvePortA!: (port: number) => void;
    const portAPending = new Promise<number>((resolve) => { resolvePortA = resolve; });
    const spawnedCwds: string[] = [];
    const emittedPorts: number[] = [];

    try {
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });
      initGitRepo(repoA, "branch-a");
      initGitRepo(repoB, "branch-b");

      const portB = await listenHttp(serverB);
      mkdirSync(join(repoB, ".pi", "run"), { recursive: true });
      writeFileSync(join(repoB, ".pi", "run", "pidiff.port"), String(portB));
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ pidiff_enable: true }));
      setGlobalSettingsPath(join(dir, "settings.json"));
      delete process.env.PI_SUBAGENT_CHILD;
      delete process.env.PI_COMS_SUPERVISED_PEER;

      events.on("diff-viewer:port", (p: unknown) => {
        if (typeof p === "number") emittedPorts.push(p);
      });

      registerPidiff(pi, {
        reconnectPollIntervalMs: 50,
        resolveSpawnPortFn: () => portAPending,
        spawnServerFn: (_port, cwd) => { spawnedCwds.push(cwd); },
        waitReadyFn: async () => true,
      });

      emitPi("session_start", { reason: "startup" }, ctxA);
      await new Promise((r) => setTimeout(r, 30));

      emitPi("session_start", { reason: "resume" }, ctxB);
      await new Promise((r) => setTimeout(r, 60));

      resolvePortA(49991);
      await new Promise((r) => setTimeout(r, 50));

      assert.deepEqual(spawnedCwds, []);
      assert.equal(readFileSync(join(repoB, ".pi", "run", "pidiff.port"), "utf-8").trim(), String(portB));
      assert.deepEqual(emittedPorts, [portB]);
    } finally {
      emitPi("session_shutdown", {}, ctxB);
      await closeServer(serverB);
      setGlobalSettingsPath(null);
      restoreEnv("PI_SUBAGENT_CHILD", prevChild);
      restoreEnv("PI_COMS_SUPERVISED_PEER", prevSupervised);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
