import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";

import { collectUsage, createPidashApiRouter, createVersionCollector, isSkillRequireBeforeWork, PIDASH_API_ROUTES, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
import { redactUsageProjectKeyForRemote } from "../../../scripts/ws-hub/usage-redaction.ts";
import { DISCORD_SLASH_COMMAND_NAMES } from "../../../extensions/pidash/discord-commands.ts";
import { createDaemonServer } from "../../../scripts/daemon-shared.ts";
import { createAsyncAgentRegistry, registerPidashSession, type PiClient } from "../../../scripts/pidash-session-state.ts";
import { ComsRegistry } from "../../../extensions/coms/coms-registry.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { clearTrackedSettingsCache } from "../../../extensions/orchestrator/bash-policy.ts";
import { entryHash } from "../../../extensions/orchestrator/memory-scoring.ts";
import { addPersistentApproval } from "../../../extensions/orchestrator/restricted-folders.ts";
import { addPersistentHostApproval } from "../../../extensions/orchestrator/tool-permissions.ts";
import { openStateDb } from "../../../extensions/orchestrator/state-db.ts";
import { MIN_PI_VERSION } from "../../../extensions/shared/pi-version.ts";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  bodyText: string;
  json: () => any;
}

function invokeRouter(
  router: ReturnType<typeof createPidashApiRouter>,
  opts: { urlPath: string; method?: string; remoteAddress?: string | undefined; origin?: string; host?: string },
): Promise<{ handled: boolean; response: MockResponse }> {
  return new Promise((resolve) => {
    const headersMap: Record<string, string> = {};
    let statusCode = 0;
    let bodyText = "";
    let ended = false;
    const reqHeaders: Record<string, string> = { host: opts.host ?? "127.0.0.1:19190" };
    if (opts.origin !== undefined) reqHeaders.origin = opts.origin;

    const req = {
      method: opts.method ?? "GET",
      url: opts.urlPath,
      headers: reqHeaders,
      socket: { remoteAddress: "remoteAddress" in opts ? opts.remoteAddress : "127.0.0.1" },
    } as unknown as IncomingMessage;

    const res = {
      get writableEnded() { return ended; },
      setHeader(name: string, value: string | number | readonly string[]) { headersMap[name.toLowerCase()] = String(value); },
      writeHead(code: number, hdrs?: Record<string, string>) {
        statusCode = code;
        if (hdrs) for (const [k, v] of Object.entries(hdrs)) headersMap[k.toLowerCase()] = String(v);
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) bodyText += String(chunk);
        ended = true;
        resolve({ handled: true, response: { statusCode, headers: headersMap, bodyText, json: () => JSON.parse(bodyText) } });
      },
    } as unknown as ServerResponse;

    const handled = router(new URL(opts.urlPath, "http://127.0.0.1:19190"), req, res);
    if (!handled) {
      resolve({ handled: false, response: { statusCode: 0, headers: headersMap, bodyText: "", json: () => null } });
    }
  });
}

function initGitRepo(repoDir: string): void {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, env: isolatedGitEnv() });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, env: isolatedGitEnv() });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, env: isolatedGitEnv() });
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, env: isolatedGitEnv() });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir, env: isolatedGitEnv() });
}

function makeBaseDeps(rootDir: string, overrides: Partial<PidashApiDeps> = {}): PidashApiDeps {
  const comsDir = path.join(rootDir, "coms");
  const homeDir = path.join(rootDir, "home");
  const pkgRoot = path.join(rootDir, "pkg");
  fs.mkdirSync(comsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(pkgRoot, { recursive: true });
  fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: "pi-orchestrator-config", version: "9.9.9" }));

  return {
    getPort: () => 19190,
    getPiClients: () => new Map<string, PiClient>(),
    getBrowserCount: () => 2,
    getAsyncAgents: () => [],
    defaultCwd: rootDir,
    comsDir,
    homeDir,
    packageRoot: pkgRoot,
    sidecarPort: 19999,
    now: () => 1_750_000_000_000,
    probeLocalHttp: async () => null,
    execVersionCmd: async (cmd, args) =>
      cmd === "pi"
        ? "1.7.0"
        : cmd === "uvx" && args[0] === "myk-pi-tools@latest" && args[1] === "--version"
          ? "6.2.0"
          : null,
    ...overrides,
  };
}

describe("pidash loopback /api/* surface", () => {
  let tmpRoot: string;
  let globalSettingsFile: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-api-test-"));
    globalSettingsFile = path.join(tmpRoot, "global-settings.json");
    fs.writeFileSync(globalSettingsFile, "{}", "utf8");
    setGlobalSettingsPath(globalSettingsFile);
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("enforces loopback-only access, GET-only 405, Origin/Host DNS-rebinding guards, and route table", async () => {
    assert.equal(PIDASH_API_ROUTES.size, 19);
    assert.equal(PIDASH_API_ROUTES.has("/api/usage"), true);
    assert.equal(PIDASH_API_ROUTES.has("/api/discord"), true);
    assert.equal(PIDASH_API_ROUTES.has("/api/decision-model"), true);
    assert.equal(PIDASH_API_ROUTES.has("/api/machines"), true);
    assert.equal(PIDASH_API_ROUTES.has("/api/podman-build-status"), true);

    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, { readPodmanBuildStatus: () => ({ state: "building", step: "layer-2" }) }),
    );
    assert.equal((await invokeRouter(router, { urlPath: "/api/unknown" })).handled, false);
    assert.equal((await invokeRouter(router, { urlPath: "/api/version", remoteAddress: "192.168.1.50" })).response.statusCode, 403);
    assert.equal((await invokeRouter(router, { urlPath: "/api/status", remoteAddress: undefined })).response.statusCode, 403);
    assert.equal((await invokeRouter(router, { urlPath: "/api/podman-build-status", remoteAddress: "10.0.0.8" })).response.statusCode, 403);
    assert.equal((await invokeRouter(router, { urlPath: "/api/version", origin: "http://192.168.1.42:8080" })).response.statusCode, 403);
    assert.equal((await invokeRouter(router, { urlPath: "/api/status", host: "rebind.attacker.example:19190" })).response.statusCode, 403);
    assert.equal((await invokeRouter(router, { urlPath: "/api/peers", method: "OPTIONS", remoteAddress: "192.168.1.50" })).response.statusCode, 403);

    const postRes = await invokeRouter(router, { urlPath: "/api/peers", method: "POST" });
    assert.equal(postRes.response.statusCode, 405);
    assert.equal(postRes.response.headers.allow, "GET");
    assert.equal((await invokeRouter(router, { urlPath: "/api/settings", method: "DELETE" })).response.statusCode, 405);

    const ipv6Ok = await invokeRouter(router, { urlPath: "/api/version", remoteAddress: "::1", origin: "http://localhost:19190" });
    assert.equal(ipv6Ok.response.statusCode, 200);
    assert.equal(ipv6Ok.response.headers["access-control-allow-origin"], "http://localhost:19190");
    assert.equal(ipv6Ok.response.headers["cache-control"], "no-store");

    const buildRes = await invokeRouter(router, { urlPath: "/api/podman-build-status" });
    assert.deepEqual(buildRes.response.json(), { state: "building", step: "layer-2" });
  });

  it("supports non-loopback pidash_bind with strict Host/Origin matching and 405 on OPTIONS/POST", async () => {
    const router = createPidashApiRouter(makeBaseDeps(tmpRoot, { getBind: () => "0.0.0.0" }));
    const ok = await invokeRouter(router, {
      urlPath: "/api/version",
      remoteAddress: "192.168.10.50",
      host: "192.168.10.198:19190",
      origin: "http://192.168.10.198:19190",
    });
    assert.equal(ok.response.statusCode, 200);
    assert.equal(ok.response.headers["access-control-allow-origin"], "http://192.168.10.198:19190");

    for (const bad of [
      { host: "rebind.evil.com:19190" },
      { host: "192.168.10.198:19190", origin: "https://evil.example" },
      { host: "192.168.10.198:19190", origin: "http://192.168.10.198:9999" },
      { host: "192.168.10.198:19190", origin: "http://192.168.10.198:19190/extra" },
      { host: "192.168.10.198:19190", origin: "http://localhost:3000" },
      { host: "127.0.0.1:19190", origin: "http://localhost:3000" },
    ]) {
      assert.equal(
        (await invokeRouter(router, { urlPath: "/api/version", remoteAddress: "192.168.10.50", ...bad })).response.statusCode,
        403,
      );
    }

    assert.equal(
      (await invokeRouter(router, {
        urlPath: "/api/version",
        method: "POST",
        remoteAddress: "192.168.10.50",
        host: "192.168.10.198:19190",
        origin: "http://192.168.10.198:19190",
      })).response.statusCode,
      405,
    );

    const { server } = createDaemonServer({
      port: 0,
      uiDir: tmpRoot,
      uiName: "test-ui",
      log: () => {},
      extraApiRoutes: createPidashApiRouter(makeBaseDeps(tmpRoot)),
      onPiMessage: () => {},
      onPiClose: () => {},
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const res = await new Promise<{ status: number; allow?: string }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: addr.port, method: "OPTIONS", path: "/api/peers" }, (r) => {
          r.resume();
          r.on("end", () => resolve({ status: r.statusCode ?? 0, allow: r.headers.allow }));
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(res.status, 405);
      assert.equal(res.allow, "GET");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rejects invalid cwd query parameters (relative, empty, missing, regular file) with 400", async () => {
    const filePath = path.join(tmpRoot, "plain.txt");
    fs.writeFileSync(filePath, "hi", "utf8");
    const router = createPidashApiRouter(makeBaseDeps(tmpRoot));
    for (const urlPath of [
      "/api/worktrees?cwd=relative/path",
      "/api/tasks?cwd=",
      `/api/memory?cwd=${encodeURIComponent(path.join(tmpRoot, "missing"))}`,
      `/api/crons?cwd=${encodeURIComponent(filePath)}`,
    ]) {
      assert.equal((await invokeRouter(router, { urlPath })).response.statusCode, 400);
    }
  });

  it("returns live peer counts, metadata, format=array, project filter, and workload-based busy state on /api/peers", async () => {
    const now = 1_750_000_000_000;
    const deps = makeBaseDeps(tmpRoot, { now: () => now });
    const base = {
      model: "m",
      pid: process.pid,
      cwd: tmpRoot,
      startedAt: new Date(now - 30_000).toISOString(),
      heartbeatAt: new Date(now - 5_000).toISOString(),
      explicit: true,
    };
    deps.getLivePeers = () => [
      { ...base, project: "proj-a", comsSessionId: "s-a", name: "alpha", purpose: "build", endpoint: "ws-hub://s-a", busy: false, contextUsedPct: 42, queueDepth: 1, workload: { agents: 1, tasks: 2, crons: 0 } },
      { ...base, project: "proj-b", comsSessionId: "s-b", name: "beta", purpose: "idle", endpoint: "ws-hub://s-b", busy: false, contextUsedPct: null, queueDepth: null, workload: { agents: 0, tasks: 3, crons: 1 } },
      { ...base, project: "proj-a", comsSessionId: "s-dead", name: "ghost", purpose: "stale", endpoint: "ws-hub://s-dead", heartbeatAt: new Date(now - 300_000).toISOString(), busy: false, contextUsedPct: null, queueDepth: null },
    ];
    deps.getSupervisionRecords = () => [
      { cname: "alpha", project: "proj-a", childPid: process.pid, container: "pi-peer-proj-a-alpha" },
    ];

    const router = createPidashApiRouter(deps);
    const all = (await invokeRouter(router, { urlPath: "/api/peers?project=*" })).response.json();
    assert.equal(all.total, 2);
    assert.equal(all.busy, 1); // alpha busy via workload.agents === 1
    assert.equal(all.idle, 1); // beta idle despite tasks/crons
    assert.equal(all.peers.some((p: any) => p.name === "ghost"), false);

    const alpha = all.peers.find((p: any) => p.name === "alpha");
    assert.equal(alpha.container, "pi-peer-proj-a-alpha");
    assert.equal(alpha.sandbox, "podman");
    assert.equal(alpha.supervised, true);
    assert.equal(alpha.busy, true);

    const beta = all.peers.find((p: any) => p.name === "beta");
    assert.equal(beta.container, null);
    assert.equal(beta.sandbox, "off");
    assert.equal(beta.supervised, false);

    const bare = (await invokeRouter(router, { urlPath: "/api/peers?format=array" })).response.json();
    assert.equal(Array.isArray(bare) && bare.length === 2, true);

    const filtered = (await invokeRouter(router, { urlPath: "/api/peers?project=proj-b" })).response.json();
    assert.equal(filtered.total, 1);
    assert.equal(filtered.peers[0].name, "beta");
  });

  it("classifies supervised/sandbox accurately against native supervised, stale, retired, and shared-name peers", async () => {
    const now = 1_750_000_000_000;
    const deps = makeBaseDeps(tmpRoot, { now: () => now });
    const base = {
      model: "m",
      cwd: tmpRoot,
      startedAt: new Date(now - 10_000).toISOString(),
      heartbeatAt: new Date(now - 1_000).toISOString(),
      explicit: true,
      busy: false,
      contextUsedPct: null,
      queueDepth: null,
    };
    deps.getLivePeers = () => [
      { ...base, project: "proj-a", comsSessionId: "s-nat", name: "native-sup", purpose: "p", pid: process.pid, endpoint: "ws-hub://s-nat" },
      { ...base, project: "proj-a", comsSessionId: "s-reuse", name: "reused", purpose: "p", pid: process.pid, piSessionId: "new-sess", endpoint: "ws-hub://s-reuse" },
      { ...base, project: "proj-a", comsSessionId: "s-ret", name: "retired", purpose: "p", pid: process.pid, endpoint: "ws-hub://s-ret" },
      { ...base, project: "proj-a", comsSessionId: "s-sh-sup", name: "shared", purpose: "sup", pid: process.pid, piSessionId: "sess-sup", endpoint: "ws-hub://s-sh-sup" },
      { ...base, project: "proj-a", comsSessionId: "s-sh-tui", name: "shared", purpose: "tui", pid: process.ppid, piSessionId: "sess-tui", endpoint: "ws-hub://s-sh-tui" },
    ];
    deps.getSupervisionRecords = () => [
      { cname: "native-sup", project: "proj-a", childPid: process.pid, sandbox: "off" },
      { cname: "reused", project: "proj-a", childPid: 999992, sandbox: "podman", container: "pi-peer-old", piSessionId: "old-sess" },
      { cname: "retired", project: "proj-a", childPid: process.pid, exitedAt: new Date(now - 20_000).toISOString() },
      { cname: "shared", project: "proj-a", childPid: process.pid, piSessionId: "sess-sup" },
    ];

    const router = createPidashApiRouter(deps);
    const peers = (await invokeRouter(router, { urlPath: "/api/peers?project=proj-a" })).response.json().peers as any[];

    assert.equal(peers.find((p) => p.name === "native-sup")?.supervised, true);
    assert.equal(peers.find((p) => p.name === "native-sup")?.sandbox, "off");
    assert.equal(peers.find((p) => p.name === "reused")?.supervised, false);
    assert.equal(peers.find((p) => p.name === "reused")?.sandbox, "off");
    assert.equal(peers.find((p) => p.name === "retired")?.supervised, false);
    assert.equal(peers.find((p) => p.name === "shared" && p.purpose === "sup")?.supervised, true);
    assert.equal(peers.find((p) => p.name === "shared" && p.purpose === "tui")?.supervised, false);
  });

  it("returns worktrees with dirty counts, COMS peers, ghostDirCount, and empty payload for non-git dirs", async () => {
    const now = 1_750_000_000_000;
    const repoDir = path.join(tmpRoot, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    const linkedWt = path.join(repoDir, ".worktrees", "feat-x");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/x", linkedWt], { cwd: repoDir, env: isolatedGitEnv() });
    fs.writeFileSync(path.join(linkedWt, "dirty.txt"), "untracked\n", "utf8");
    fs.mkdirSync(path.join(repoDir, ".worktrees", "stale-ghost"), { recursive: true });

    const deps = makeBaseDeps(tmpRoot, {
      now: () => now,
      getLivePeers: () => [
        {
          project: "repo",
          comsSessionId: "s-wt",
          name: "peer-x",
          purpose: "wt",
          model: "m",
          pid: process.pid,
          endpoint: "ws-hub://s-wt",
          cwd: linkedWt,
          startedAt: new Date(now - 10_000).toISOString(),
          heartbeatAt: new Date(now - 1_000).toISOString(),
          explicit: true,
          busy: true,
          contextUsedPct: null,
          queueDepth: null,
        },
      ],
    });

    const router = createPidashApiRouter(deps);
    const gitRes = (await invokeRouter(router, { urlPath: `/api/worktrees?cwd=${encodeURIComponent(repoDir)}` })).response.json();
    assert.equal(gitRes.isGitRepo, true);
    assert.equal(gitRes.count, 2);
    assert.equal(gitRes.ghostDirCount, 1);
    const feat = gitRes.worktrees.find((w: any) => w.branch === "feat/x");
    assert.equal(feat.dirty, true);
    assert.deepEqual(feat.activeComsPeers, ["peer-x"]);

    const plainDir = path.join(tmpRoot, "plain");
    fs.mkdirSync(plainDir, { recursive: true });
    const plainRes = (await invokeRouter(router, { urlPath: `/api/worktrees?cwd=${encodeURIComponent(plainDir)}` })).response.json();
    assert.equal(plainRes.isGitRepo, false);
    assert.equal(plainRes.count, 0);
  });

  it("serves /api/tasks exclusively from pi-ws-server ignoring stale local .pi/tasks disk files", async () => {
    const projDir = path.join(tmpRoot, "proj-tasks-disk-ignored");
    const tasksDir = path.join(projDir, ".pi", "tasks");
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.writeFileSync(
      path.join(tasksDir, "tasks-stale.json"),
      JSON.stringify({ nextId: 2, tasks: [{ id: "99", subject: "Stale disk task", status: "pending", assignee: "llm", blockedBy: [] }] }),
    );

    const liveTasks = [
      { id: "1", subject: "Merge PR", description: "SECRET_DESC", status: "pending", assignee: "user", blockedBy: [], sessionId: "remote-sess1", project: "/home/dev/repo", cname: "remote-worker" } as any,
      { id: "2", subject: "Run tests", description: "PRIVATE", status: "in_progress", assignee: "llm", blockedBy: ["1"], sessionId: "remote-sess1", project: "/home/dev/repo", cname: "remote-worker" } as any,
      { id: "3", subject: "Done item", status: "completed", assignee: "llm", blockedBy: [], sessionId: "remote-sess1", project: "/home/dev/repo" },
      { id: "4", subject: "Removed", status: "deleted", assignee: "user", blockedBy: [], sessionId: "remote-sess1", project: "/home/dev/repo" },
    ];

    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        fetchLiveTasks: async () => liveTasks,
      }),
    );
    const res = await invokeRouter(router, { urlPath: `/api/tasks?cwd=${encodeURIComponent(projDir)}&session=remote-sess1` });
    assert.equal(res.response.statusCode, 200);
    const body = res.response.json();
    assert.equal(body.total, 3);
    assert.equal(body.open, 2);
    assert.equal(body.userPending, 1);
    assert.equal(res.response.bodyText.includes("Stale disk task"), false);
    assert.equal(res.response.bodyText.includes("SECRET_DESC"), false);
    assert.equal(body.tasks[0].cname, "remote-worker");
  });

  it("filters /api/tasks by assignee", async () => {
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        getLiveTasks: () => [
          { id: "1", subject: "User task", status: "pending", assignee: "user", blockedBy: [], sessionId: "s1", project: "proj-a" },
          { id: "2", subject: "LLM task", status: "in_progress", assignee: "llm", blockedBy: [], sessionId: "s2", project: "proj-b" },
        ],
      }),
    );
    const byAssignee = (await invokeRouter(router, { urlPath: "/api/tasks?assignee=user" })).response.json();
    assert.equal(byAssignee.total, 1);
    assert.equal(byAssignee.tasks[0].subject, "User task");
  });

  it("filters /api/tasks by project", async () => {
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        getLiveTasks: () => [
          { id: "1", subject: "User task", status: "pending", assignee: "user", blockedBy: [], sessionId: "s1", project: "proj-a" },
          { id: "2", subject: "LLM task", status: "in_progress", assignee: "llm", blockedBy: [], sessionId: "s2", project: "proj-b" },
        ],
      }),
    );
    const byProject = (await invokeRouter(router, { urlPath: "/api/tasks?project=proj-b" })).response.json();
    assert.equal(byProject.total, 1);
    assert.equal(byProject.tasks[0].sessionId, "s2");
  });

  it("rejects invalid assignee on /api/tasks with 400", async () => {
    const router = createPidashApiRouter(makeBaseDeps(tmpRoot, { getLiveTasks: () => [] }));
    assert.equal((await invokeRouter(router, { urlPath: "/api/tasks?assignee=admin" })).response.statusCode, 400);
  });

  it("rejects invalid session path separators on /api/tasks with 400", async () => {
    const router = createPidashApiRouter(makeBaseDeps(tmpRoot, { getLiveTasks: () => [] }));
    assert.equal((await invokeRouter(router, { urlPath: "/api/tasks?session=../escape" })).response.statusCode, 400);
  });

  it("scopes /api/tasks to repo project when cwd is provided without project", async () => {
    const repoA = path.join(tmpRoot, "repo-alpha");
    fs.mkdirSync(repoA, { recursive: true });
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        getLiveTasks: () => [
          { id: "1", subject: "Alpha host task", status: "pending", assignee: "llm", blockedBy: [], sessionId: "s-a", project: "repo-alpha" },
          { id: "2", subject: "Beta other repo task", status: "pending", assignee: "llm", blockedBy: [], sessionId: "s-b", project: "repo-beta" },
        ],
      }),
    );
    const scoped = (await invokeRouter(router, { urlPath: `/api/tasks?cwd=${encodeURIComponent(repoA)}` })).response.json();
    assert.equal(scoped.total, 1);
    assert.equal(scoped.tasks[0].subject, "Alpha host task");

    const allRepos = (await invokeRouter(router, { urlPath: `/api/tasks?cwd=${encodeURIComponent(repoA)}&project=*` })).response.json();
    assert.equal(allRepos.total, 2);
  });

  it("serves /api/tasks from live cache without calling fetchLiveTasks unless refresh is requested", async () => {
    let liveFetchCalls = 0;
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        fetchLiveTasks: async () => {
          liveFetchCalls++;
          return [{ id: "2", subject: "Refreshed task", status: "pending", assignee: "llm", blockedBy: [], sessionId: "s1" }];
        },
        getLiveTasks: () => [
          { id: "1", subject: "Cached hub task", status: "in_progress", assignee: "llm", blockedBy: [], sessionId: "s1" },
        ],
      }),
    );
    const cachedRes = (await invokeRouter(router, { urlPath: "/api/tasks" })).response.json();
    assert.equal(cachedRes.tasks[0].subject, "Cached hub task");
    assert.equal(liveFetchCalls, 0);

    const refreshRes = (await invokeRouter(router, { urlPath: "/api/tasks?refresh=1" })).response.json();
    assert.equal(refreshRes.tasks[0].subject, "Refreshed task");
    assert.equal(liveFetchCalls, 1);
  });

  it("redacts host paths on /api/tasks for non-loopback remote callers", async () => {
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        getBind: () => "0.0.0.0",
        getLiveTasks: () => [
          { id: "1", subject: "Remote visible", status: "pending", assignee: "llm", blockedBy: [], sessionId: "s1", project: "/home/secret/my-repo" },
        ],
      }),
    );
    const res = await invokeRouter(router, {
      urlPath: "/api/tasks",
      remoteAddress: "192.168.1.44",
      host: "192.168.1.10:19190",
    });
    assert.equal(res.response.statusCode, 200);
    const body = res.response.json();
    assert.equal("cwd" in body, false);
    assert.equal(body.tasks[0].project, "my-repo");
    assert.equal(res.response.bodyText.includes("/home/secret"), false);
  });

  it("falls back to cached pi-ws-server task snapshots when live refresh RPC fails", async () => {
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        fetchLiveTasks: async () => {
          throw new Error("hub reconnecting");
        },
        getLiveTasks: () => [
          { id: "7", subject: "Cached hub task", status: "in_progress", assignee: "llm", blockedBy: [], sessionId: "podman-1" },
        ],
      }),
    );
    const res = await invokeRouter(router, { urlPath: "/api/tasks?refresh=1" });
    assert.equal(res.response.statusCode, 200);
    assert.equal(res.response.json().tasks[0].subject, "Cached hub task");
  });

  it("serves running sync+async /api/agents and /api/crons without leaking private task/output text", async () => {
    const now = 1_750_000_050_000;
    const piClients = new Map<string, PiClient>();
    registerPidashSession(piClients, {}, { sessionId: "sess-1", cwd: tmpRoot }, () => {});
    const reg = createAsyncAgentRegistry(piClients, () => {});
    reg.register({}, { id: "job-1", name: "PR Reviewer", agent: "code-reviewer-quality", mode: "async", task: "SECRET_TASK", cwd: tmpRoot, sessionId: "sess-1", taskId: "42", startedAt: now - 15_000 });
    reg.event({}, { id: "job-1", event: { type: "tool_execution_start", toolName: "bash" } });
    reg.event({}, { id: "job-1", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "PRIVATE_OUTPUT" } } });

    const deps = makeBaseDeps(tmpRoot, {
      now: () => now,
      packageRoot: undefined,
      getPiClients: () => piClients,
      getAsyncAgents: () => reg.agents.values(),
      getSyncAgents: () => [{ id: "sync-1", name: "python-expert", agent: "python-expert", mode: "sync", task: "SECRET_SYNC", cwd: tmpRoot, sessionId: "sess-1", taskId: null, startedAt: now - 4_000, currentTool: "read", text: "" }],
    });
    const router = createPidashApiRouter(deps);
    const agentsRes = await invokeRouter(router, { urlPath: "/api/agents?session=sess-1" });
    const agentsJson = agentsRes.response.json();
    assert.equal(agentsJson.count, 2);
    assert.equal(agentsRes.response.bodyText.includes("PRIVATE_OUTPUT"), false);
    assert.equal(agentsRes.response.bodyText.includes("SECRET_TASK"), false);

    // Dynamic catalog of available bundled agents (incl. e2e-test-planner & e2e-test-executor) without systemPrompt leaks
    const available: Array<{ name: string; description: string; tools: string[]; source: string; systemPrompt?: unknown }> = agentsJson.available;
    for (const [name, expectedTools] of [
      ["e2e-test-planner", ["read", "write", "bash"]],
      ["e2e-test-executor", ["read", "write", "edit", "bash"]],
    ] as const) {
      const entry = available.find((a) => a.name === name);
      assert.ok(entry, `expected ${name} in /api/agents available list`);
      assert.equal(entry.source, "package");
      assert.deepEqual(entry.tools, [...expectedTools]);
      assert.equal(entry.systemPrompt, undefined);
    }

    // Project override precedence on /api/agents?cwd=... without leaking prompt body
    const overrideProj = path.join(tmpRoot, "proj-agents-override");
    fs.mkdirSync(path.join(overrideProj, ".pi", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(overrideProj, ".pi", "agents", "e2e-test-planner.md"),
      "---\nname: e2e-test-planner # inline comment\ndescription: >-\n  Project custom\n  folded planner\ntools: [read, write]\n---\n\nSECRET_PROMPT_BODY\n",
      "utf8",
    );
    // Symlink escape inside .pi/agents pointing outside workspace must be ignored
    const outsideSecret = path.join(tmpRoot, "outside-secret-agent.md");
    fs.writeFileSync(
      outsideSecret,
      "---\nname: escaped-agent\ndescription: Should never appear\ntools: bash\n---\n\nBODY\n",
      "utf8",
    );
    fs.symlinkSync(outsideSecret, path.join(overrideProj, ".pi", "agents", "escaped-agent.md"));

    const overrideRes = await invokeRouter(router, { urlPath: `/api/agents?cwd=${encodeURIComponent(overrideProj)}` });
    assert.equal(overrideRes.response.statusCode, 200);
    assert.equal(overrideRes.response.bodyText.includes("SECRET_PROMPT_BODY"), false);
    const overrideAvail = overrideRes.response.json().available as Array<any>;
    const overriddenPlanner = overrideAvail.find((a) => a.name === "e2e-test-planner");
    assert.equal(overriddenPlanner?.source, "project");
    assert.equal(overriddenPlanner?.description, "Project custom folded planner");
    assert.deepEqual(overriddenPlanner?.tools, ["read", "write"]);
    assert.equal(overrideAvail.some((a) => a.name === "escaped-agent"), false);

    // Omitting ?cwd= resolves active session's cwd (not daemon defaultCwd) and honors PI_CODING_AGENT_DIR
    const customUserAgentDir = path.join(tmpRoot, "custom-agent-dir");
    fs.mkdirSync(path.join(customUserAgentDir, "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(customUserAgentDir, "agents", "custom-user.md"),
      "---\nname: custom-user-agent\ndescription: From PI_CODING_AGENT_DIR\ntools:\n  - read\n  - bash\n---\n\nBODY\n",
      "utf8",
    );
    const activeClients = new Map<string, PiClient>();
    registerPidashSession(activeClients, {}, { sessionId: "sess-active", cwd: overrideProj }, () => {});
    const activeRouter = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        packageRoot: undefined,
        defaultCwd: tmpRoot,
        env: { PI_CODING_AGENT_DIR: customUserAgentDir },
        getPiClients: () => activeClients,
        getBind: () => "0.0.0.0",
      }),
    );
    const implicitCwdRes = await invokeRouter(activeRouter, { urlPath: "/api/agents" });
    const implicitAvail = implicitCwdRes.response.json().available as Array<any>;
    assert.equal(implicitAvail.find((a) => a.name === "e2e-test-planner")?.source, "project");
    assert.deepEqual(implicitAvail.find((a) => a.name === "custom-user-agent")?.tools, ["read", "bash"]);

    // LAN caller on explicitly non-loopback bind (0.0.0.0) gets full available agents (no localhost-only stripping)
    const remoteRes = await invokeRouter(activeRouter, {
      urlPath: `/api/agents?cwd=${encodeURIComponent(overrideProj)}`,
      remoteAddress: "100.64.0.10",
      host: "100.64.0.1:19190",
    });
    assert.equal(remoteRes.response.statusCode, 200);
    const remoteAvail = remoteRes.response.json().available as Array<any>;
    assert.equal(remoteAvail.some((a) => a.name === "custom-user-agent"), true);
    assert.equal(remoteAvail.find((a) => a.name === "e2e-test-planner")?.source, "project");

    // Nested workspace inside a git repo selects only the nearest .pi/agents (matching orchestrator runtime)
    const monoRepo = path.join(tmpRoot, "mono-repo");
    const pkgDir = path.join(monoRepo, "packages", "web");
    const deepSub = path.join(pkgDir, "src");
    fs.mkdirSync(monoRepo, { recursive: true });
    execFileSync("git", ["init", "-q", monoRepo], { env: isolatedGitEnv() });
    fs.mkdirSync(path.join(monoRepo, ".pi", "agents"), { recursive: true });
    fs.mkdirSync(path.join(pkgDir, ".pi", "agents"), { recursive: true });
    fs.mkdirSync(deepSub, { recursive: true });
    fs.writeFileSync(
      path.join(monoRepo, ".pi", "agents", "root-only.md"),
      "---\nname: root-only-agent\ndescription: Root level only\ntools: read\n---\n\nBODY\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(pkgDir, ".pi", "agents", "pkg-override.md"),
      "---\nname: pkg-only-agent\ndescription: Nearest package agent\ntools: read\n---\n\nBODY\n",
      "utf8",
    );
    const nestedRes = await invokeRouter(router, { urlPath: `/api/agents?cwd=${encodeURIComponent(deepSub)}` });
    const nestedAvail = nestedRes.response.json().available as Array<any>;
    assert.equal(nestedAvail.some((a) => a.name === "pkg-only-agent" && a.source === "project"), true);
    assert.equal(nestedAvail.some((a) => a.name === "root-only-agent"), false);

    const projDir = path.join(tmpRoot, "proj-crons");
    fs.mkdirSync(path.join(projDir, ".pi", "cron"), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, ".pi", "cron", "crons.json"),
      JSON.stringify({
        version: 1,
        tasks: [
          { id: "c1", scope: "project", cwd: projDir, description: "Check CI", task: "SECRET_CRON", intervalMs: 300_000, createdAt: now, paused: false, quiet_on_noop: true, precheck: "echo SECRET_PRECHECK", lastOutcome: "noop" },
          { id: "c2", scope: "project", cwd: projDir, description: "Paused", task: "SECRET_2", intervalMs: 600_000, createdAt: now, paused: true },
        ],
      }),
    );
    const cronsRes = await invokeRouter(router, { urlPath: `/api/crons?cwd=${encodeURIComponent(projDir)}` });
    assert.equal(cronsRes.response.json().active, 1);
    assert.equal(cronsRes.response.json().paused, 1);
    assert.equal(cronsRes.response.bodyText.includes("SECRET_CRON"), false);
    assert.deepEqual(cronsRes.response.json().crons.map((c: any) => c.hasPrecheck), [true, false]);
    assert.equal(cronsRes.response.bodyText.includes("SECRET_PRECHECK"), false);
  });

  it("redacts secrets, filters overrides/categories, and resolves env precedence on /api/settings", async () => {
    const projDir = path.join(tmpRoot, "proj-settings");
    fs.mkdirSync(path.join(projDir, ".pi"), { recursive: true });
    fs.mkdirSync(path.join(projDir, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ dangerous_command_allowlist: ["curl -H 'Authorization: Bearer ghp_1234567890abcdef' https://api.example.com"], dream_interval_hours: 6 }),
    );
    fs.writeFileSync(globalSettingsFile, JSON.stringify({ discord_bot_token: "MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkw", dco: false }));
    const prevDco = process.env.PI_DCO;
    const prevDesktopNotifications = process.env.PI_DESKTOP_NOTIFICATIONS;
    process.env.PI_DCO = "true";
    delete process.env.PI_DESKTOP_NOTIFICATIONS;
    clearSettingsCache();
    try {
      const router = createPidashApiRouter(makeBaseDeps(tmpRoot));
      const ov = await invokeRouter(router, { urlPath: `/api/settings?cwd=${encodeURIComponent(projDir)}&only_overrides=true` });
      assert.equal(ov.response.bodyText.includes("ghp_1234567890abcdef"), false);
      assert.equal(ov.response.bodyText.includes("MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkw"), false);
      const allowlist = ov.response.json().settings.find((s: any) => s.key === "dangerous_command_allowlist");
      assert.equal("terminal_only" in allowlist, false);
      assert.match(allowlist.effective[0], /\[REDACTED\]/);

      const git = (await invokeRouter(router, { urlPath: `/api/settings?cwd=${encodeURIComponent(projDir)}&category=Git` })).response.json();
      assert.equal(git.settings.find((s: any) => s.key === "dco")?.source, "E");
      const enf = (await invokeRouter(router, { urlPath: `/api/settings?cwd=${encodeURIComponent(projDir)}&category=Enforcement` })).response.json();
      assert.deepEqual(enf.settings.find((s: any) => s.key === "enforce_agent_routing")?.enum, ["off", "overrides", "all"]);
      const ui = (await invokeRouter(router, { urlPath: `/api/settings?cwd=${encodeURIComponent(projDir)}&category=UI` })).response.json();
      const desktopNotif = ui.settings.find((s: any) => s.key === "desktop_notifications");
      assert.ok(desktopNotif);
      assert.equal(desktopNotif.effective, true);
      assert.equal(desktopNotif.source, "D");
      assert.equal(desktopNotif.global_only, false);
    } finally {
      if (prevDco === undefined) delete process.env.PI_DCO;
      else process.env.PI_DCO = prevDco;
      if (prevDesktopNotifications === undefined) delete process.env.PI_DESKTOP_NOTIFICATIONS;
      else process.env.PI_DESKTOP_NOTIFICATIONS = prevDesktopNotifications;
      clearSettingsCache();
    }
  });

  it("unions global + project security lists on /api/settings with P+G source and trust-gated tracked exclusion (#1866)", async () => {
    const projDir = path.join(tmpRoot, "proj-union-1866");
    fs.mkdirSync(path.join(projDir, ".pi"), { recursive: true });
    initGitRepo(projDir);
    fs.writeFileSync(
      path.join(projDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        outside_cwd_allowlist: ["/srv/shared", "/srv/project-x"],
        restricted_folders: ["/rf/project-x"],
      }),
      "utf8",
    );
    fs.writeFileSync(
      globalSettingsFile,
      JSON.stringify({ outside_cwd_allowlist: ["/srv/shared", "/srv/global-a"], restricted_folders: ["/rf/global-a"] }),
      "utf8",
    );
    clearSettingsCache();
    const router = createPidashApiRouter(makeBaseDeps(tmpRoot));
    const settingsUrl = (extra = "") => `/api/settings?cwd=${encodeURIComponent(projDir)}${extra}`;
    try {
      // Untracked project: unioned effective + P+G source for both keys
      const res = (await invokeRouter(router, { urlPath: settingsUrl() })).response.json();
      const oca = res.settings.find((s: any) => s.key === "outside_cwd_allowlist");
      assert.equal(oca.source, "P+G");
      assert.deepEqual(oca.effective, ["/srv/shared", "/srv/global-a", "/srv/project-x"]);
      const rf = res.settings.find((s: any) => s.key === "restricted_folders");
      assert.equal(rf.source, "P+G");
      assert.deepEqual(rf.effective, ["/rf/global-a", "/rf/project-x"]);

      // only_overrides=true keeps P+G entries
      const ov = (await invokeRouter(router, { urlPath: settingsUrl("&only_overrides=true") })).response.json();
      assert.ok(ov.settings.some((s: any) => s.key === "outside_cwd_allowlist" && s.source === "P+G"));

      // Tracked project file: trust-gated allowlist excluded from effective; restricted_folders stays unioned
      execFileSync("git", ["add", ".pi/pi-config-settings.json"], { cwd: projDir, env: isolatedGitEnv(), stdio: "ignore" });
      clearTrackedSettingsCache();
      const tracked = (await invokeRouter(router, { urlPath: settingsUrl() })).response.json();
      const toca = tracked.settings.find((s: any) => s.key === "outside_cwd_allowlist");
      assert.equal(toca.source, "G");
      assert.deepEqual(toca.effective, ["/srv/shared", "/srv/global-a"]);
      const trf = tracked.settings.find((s: any) => s.key === "restricted_folders");
      assert.equal(trf.source, "P+G");
      assert.deepEqual(trf.effective, ["/rf/global-a", "/rf/project-x"]);

      // Global allowlist removed: tracked-only allowlist reports source D and is excluded from only_overrides
      fs.writeFileSync(globalSettingsFile, JSON.stringify({ restricted_folders: ["/rf/global-a"] }), "utf8");
      clearSettingsCache();
      clearTrackedSettingsCache();
      const ovTracked = (await invokeRouter(router, { urlPath: settingsUrl("&only_overrides=true") })).response.json();
      assert.equal(ovTracked.settings.some((s: any) => s.key === "outside_cwd_allowlist"), false);
      assert.equal(ovTracked.settings.find((s: any) => s.key === "restricted_folders")?.source, "P+G");
      const dSource = (await invokeRouter(router, { urlPath: settingsUrl() })).response.json();
      assert.equal(dSource.settings.find((s: any) => s.key === "outside_cwd_allowlist")?.source, "D");
    } finally {
      clearTrackedSettingsCache();
      clearSettingsCache();
    }
  });

  it("reads /api/memory and /api/review strictly read-only, sums SQLite scores, and handles corrupt rows", async () => {
    const cleanDir = path.join(tmpRoot, "clean");
    fs.mkdirSync(cleanDir, { recursive: true });
    const router = createPidashApiRouter(makeBaseDeps(tmpRoot));
    assert.equal((await invokeRouter(router, { urlPath: `/api/memory?cwd=${encodeURIComponent(cleanDir)}` })).response.json().topicCount, 0);
    assert.equal((await invokeRouter(router, { urlPath: `/api/review?cwd=${encodeURIComponent(cleanDir)}` })).response.json().status, "none");
    assert.equal(fs.existsSync(path.join(cleanDir, ".pi")), false);

    // Legacy memory-scores.json stays unmigrated and untouched without creating state.db
    const legacyMemDir = path.join(tmpRoot, "proj-mem-legacy");
    fs.mkdirSync(path.join(legacyMemDir, ".pi", "memory", "topics"), { recursive: true });
    fs.mkdirSync(path.join(legacyMemDir, ".pi", "data"), { recursive: true });
    fs.writeFileSync(path.join(legacyMemDir, ".pi", "memory", "topics", "lessons.md"), "- [lesson] keep GET read-only\n", "utf8");
    const legacyScoresPath = path.join(legacyMemDir, ".pi", "data", "memory-scores.json");
    const legacyContent = JSON.stringify({ entries: { deadbeef: { topic: "lessons", stability: 1 } } });
    fs.writeFileSync(legacyScoresPath, legacyContent, "utf8");
    assert.equal((await invokeRouter(router, { urlPath: `/api/memory?cwd=${encodeURIComponent(legacyMemDir)}` })).response.statusCode, 200);
    assert.equal(fs.existsSync(path.join(legacyMemDir, ".pi", "data", "state.db")), false);
    assert.equal(fs.readFileSync(legacyScoresPath, "utf8"), legacyContent);

    const projDir = path.join(tmpRoot, "proj-mem-rev");
    const topicsDir = path.join(projDir, ".pi", "memory", "topics");
    const dataDir = path.join(projDir, ".pi", "data");
    fs.mkdirSync(topicsDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const line1 = "- [lesson] keep GET read-only";
    const line2 = "- [lesson] verify HMAC prefixes";
    fs.writeFileSync(path.join(topicsDir, "lessons.md"), `${line1}\n${line2}\n`, "utf8");
    fs.writeFileSync(path.join(projDir, ".pi", "memory", ".dream-watermark"), "2026-11-28T04:00:00.000Z\n", "utf8");
    fs.writeFileSync(
      path.join(projDir, ".pi", "memory", "promotions.md"),
      [
        "### promo-1",
        "- destination: enforcement",
        "- status: proposed",
        "- category: lesson",
        "- text: never run git add .",
        "- reason: repeated mistake",
        "- created: 2026-11-28T01:00:00.000Z",
        "- evidence_count: 3",
        "",
      ].join("\n"),
      "utf8",
    );

    const db = openStateDb(path.join(dataDir, "state.db"));
    db.prepare("INSERT OR REPLACE INTO kv_state (store_key, payload, revision, updated_at) VALUES (?, ?, 1, ?)").run(
      "memory-scoring",
      JSON.stringify({ hashAlgo: "sha256", entries: { [entryHash(line1)]: { score: 1.5 }, [entryHash(line2)]: { score: 2.25 } } }),
      "2026-11-28T05:00:00.000Z",
    );
    db.prepare("INSERT OR REPLACE INTO kv_state (store_key, payload, revision, updated_at) VALUES (?, ?, 1, ?)").run(
      "pi-config-review-state",
      "{corrupt json",
      "2026-11-28T05:00:00.000Z",
    );
    db.close();

    const mem = (await invokeRouter(router, { urlPath: `/api/memory?cwd=${encodeURIComponent(projDir)}` })).response.json();
    assert.equal(mem.topics[0].hotness, 3.75);
    assert.equal(mem.pendingPromotionsCount, 1);

    const revCorrupt = (await invokeRouter(router, { urlPath: `/api/review?cwd=${encodeURIComponent(projDir)}` })).response.json();
    assert.equal(revCorrupt.status, "unavailable");

    const legacyRevDir = path.join(tmpRoot, "proj-rev-legacy");
    fs.mkdirSync(path.join(legacyRevDir, ".pi", "data"), { recursive: true });
    fs.writeFileSync(
      path.join(legacyRevDir, ".pi", "data", "pi-config-review-state.jsonl"),
      JSON.stringify({ status: "clean", cycle: 3, subject: { kind: "local", head_sha: "abc1234" }, findings_count: 0 }, null, 2),
    );
    const revOk = (await invokeRouter(router, { urlPath: `/api/review?cwd=${encodeURIComponent(legacyRevDir)}` })).response.json();
    assert.equal(revOk.status, "clean");
    assert.equal(revOk.lastReviewedSha, "abc1234");
  });

  it("exposes pendingOptimizations on /api/memory", async () => {
    const router = createPidashApiRouter(makeBaseDeps(tmpRoot));
    const projDir = path.join(tmpRoot, "proj-opt-api");
    fs.mkdirSync(path.join(projDir, ".pi", "memory"), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, ".pi", "memory", "promotions.md"),
      [
        "### opt111111111",
        "- destination: optimize",
        "- status: proposed",
        "- category: efficiency",
        "- text: Quiet build script stdout",
        "- reason: Emits 38 KB per run",
        "- created: 2026-11-28T05:00:00.000Z",
        "- evidence_count: 3",
        "- target_file: scripts/build.sh",
        "- measured_waste: 38 KB/run (~9.5k tokens)",
        "- suggestion: Write verbose output to temp log",
        "",
        "### opt222222222",
        "- destination: optimize",
        "- status: rejected",
        "- category: efficiency",
        "- text: Already dismissed item",
        "- reason: Old",
        "- created: 2026-11-28T05:00:00.000Z",
        "",
      ].join("\n"),
    );

    const mem = (await invokeRouter(router, { urlPath: `/api/memory?cwd=${encodeURIComponent(projDir)}` })).response.json();
    assert.equal(mem.pendingOptimizationCount, 1);
    assert.equal(mem.pendingOptimizations.length, 1);
    assert.equal(mem.pendingOptimizations[0].id, "opt111111111");
    assert.equal(mem.pendingOptimizations[0].targetFile, "scripts/build.sh");
    assert.equal(mem.pendingOptimizations[0].measuredWaste, "38 KB/run (~9.5k tokens)");
    assert.equal(mem.pendingOptimizations[0].evidenceCount, 3);
  });

  it("sanitizes absolute targetFile paths on /api/memory for remote callers", async () => {
    const router = createPidashApiRouter(makeBaseDeps(tmpRoot, { getBind: () => "0.0.0.0" }));
    const projDir = path.join(tmpRoot, "proj-opt-remote");
    fs.mkdirSync(path.join(projDir, ".pi", "memory"), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, ".pi", "memory", "promotions.md"),
      [
        "### opt333333333",
        "- destination: optimize",
        "- status: proposed",
        "- category: efficiency",
        "- text: Trim verbose script",
        "- reason: High stdout volume",
        "- created: 2026-11-28T05:00:00.000Z",
        "- target_file: /home/secret-user/private/noisy.sh",
        "",
      ].join("\n"),
    );

    const res = await invokeRouter(router, {
      urlPath: `/api/memory?cwd=${encodeURIComponent(projDir)}`,
      remoteAddress: "192.168.10.50",
      host: "192.168.10.198:19190",
      origin: "http://192.168.10.198:19190",
    });
    assert.equal(res.response.statusCode, 200);
    const mem = res.response.json();
    assert.equal(mem.pendingOptimizationCount, 1);
    assert.equal(mem.pendingOptimizations[0].targetFile, "noisy.sh");
  });

  it("serves /api/trail (indexed/missing/stale), /api/skills, /api/daemons, /api/security, /api/version, and /api/status", async () => {
    const repoDir = path.join(tmpRoot, "proj-all");
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const deps = makeBaseDeps(tmpRoot, {
      sidecarPort: 9100,
      probeLocalHttp: async (port, urlPath) => {
        if (port === 19291 && urlPath === "/api/health") return { ok: true, status: 200, body: { status: "ok", port: 19291 } };
        if (port === 9100 && urlPath === "/health") return { ok: true, status: 200, body: { status: "ok" } };
        return null;
      },
    });
    const router = createPidashApiRouter(deps);

    // /api/trail missing -> indexed -> stale
    assert.equal((await invokeRouter(router, { urlPath: `/api/trail?cwd=${encodeURIComponent(repoDir)}` })).response.json().status, "missing");
    const graphDir = path.join(repoDir, ".trail", "cache", ".graph");
    fs.mkdirSync(graphDir, { recursive: true });
    const wiringPath = path.join(graphDir, "wiring.json");
    fs.writeFileSync(wiringPath, JSON.stringify({ nodes: [{ id: "1", name: "a", path: "src/a.ts" }, { id: "2", name: "b", path: "src/b.ts" }], meta: { nodeCount: 2 } }));
    const hash = createHash("sha256").update("sess-trail").digest("hex");
    fs.mkdirSync(path.join(repoDir, ".pi", "tmp"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".pi", "tmp", `trail-savings-${hash}.json`), JSON.stringify({ tokenSavings: 4200 }));
    const trailIndexed = (await invokeRouter(router, { urlPath: `/api/trail?cwd=${encodeURIComponent(repoDir)}&session=sess-trail` })).response.json();
    assert.equal(trailIndexed.status, "indexed");
    assert.equal(trailIndexed.sessionTokenSavings, 4200);
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(wiringPath, oldTime, oldTime);
    assert.equal((await invokeRouter(router, { urlPath: `/api/trail?cwd=${encodeURIComponent(repoDir)}` })).response.json().status, "stale");

    // /api/skills
    fs.mkdirSync(path.join(repoDir, ".pi", "skills", "adopted-s"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".pi", "skills", "unmarked-s"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".pi", "skills", "adopted-s", "SKILL.md"), "---\nname: adopted-s\nskill-maintenance: auto\n---\n");
    fs.writeFileSync(path.join(repoDir, ".pi", "skills", "unmarked-s", "SKILL.md"), "---\nname: unmarked-s\n---\n");
    const skills = (await invokeRouter(router, { urlPath: `/api/skills?cwd=${encodeURIComponent(repoDir)}` })).response.json();
    assert.deepEqual(skills.adopted, ["adopted-s"]);
    assert.deepEqual(skills.unmarkedAdoptable, ["unmarked-s"]);

    // /api/daemons (healthy & degraded)
    fs.mkdirSync(path.join(repoDir, ".pi", "run"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".pi", "run", "pidiff.port"), "19291\n");
    fs.writeFileSync(path.join(repoDir, ".pi", "run", "pidiff.pid"), "55555\n");
    const daemons = (await invokeRouter(router, { urlPath: `/api/daemons?cwd=${encodeURIComponent(repoDir)}` })).response.json();
    assert.equal(daemons.pidiff.running, true);
    assert.equal(daemons.piSidecar.running, true);

    const degRouter = createPidashApiRouter(makeBaseDeps(tmpRoot, { getStartupError: () => "discord login failed" }));
    assert.equal((await invokeRouter(degRouter, { urlPath: `/api/daemons?cwd=${encodeURIComponent(repoDir)}` })).response.json().pidash.status, "degraded");

    // /api/security (read-only unmigrated DB + writer-signed approvals + path redaction)
    const roDir = path.join(tmpRoot, "sec-ro");
    fs.mkdirSync(path.join(roDir, ".pi", "data"), { recursive: true });
    const roDbPath = path.join(roDir, ".pi", "data", "state.db");
    const roDb = new DatabaseSync(roDbPath);
    roDb.exec("CREATE TABLE legacy_only (id INTEGER PRIMARY KEY)");
    roDb.close();
    const beforeBytes = fs.readFileSync(roDbPath);
    assert.equal((await invokeRouter(router, { urlPath: `/api/security?cwd=${encodeURIComponent(roDir)}` })).response.json().restricted_folders.persistentApprovalCount, 0);
    assert.deepEqual(fs.readFileSync(roDbPath), beforeBytes);

    fs.mkdirSync(path.join(repoDir, ".pi", "data"), { recursive: true });
    const secDb = path.join(repoDir, ".pi", "data", "state.db");
    addPersistentApproval(repoDir, "directory", "/tmp/approved", "/tmp/restricted", secDb, undefined, deps.homeDir!);
    addPersistentHostApproval(repoDir, "fetch_content", "docs.example.com", secDb, undefined, deps.homeDir!);
    fs.writeFileSync(path.join(repoDir, ".pi", "pi-config-settings.json"), JSON.stringify({ restricted_folders: ["/home/alice/super-secret-vault"] }));
    clearSettingsCache();
    const secRes = await invokeRouter(router, { urlPath: `/api/security?cwd=${encodeURIComponent(repoDir)}` });
    assert.equal(secRes.response.json().restricted_folders.persistentApprovalCount, 1);
    assert.equal(secRes.response.json().tool_permissions.hostGrantCount, 1);
    assert.equal(secRes.response.bodyText.includes("super-secret-vault"), false);

    // /api/version & /api/status
    const ver = (await invokeRouter(router, { urlPath: "/api/version" })).response.json();
    assert.equal(ver.minPiVersion, MIN_PI_VERSION);
    assert.equal(ver.piOrchestratorConfig, "9.9.9");
    assert.equal(ver.mykPiTools, "6.2.0");

    const status = (await invokeRouter(router, { urlPath: `/api/status?cwd=${encodeURIComponent(repoDir)}&project=*` })).response.json();
    for (const k of ["sessions", "peers", "worktrees", "tasks", "agents", "crons", "settings", "memory", "review", "trail", "skills", "daemons", "security", "version"]) {
      assert.ok(k in status, `missing ${k}`);
    }
  });

  it("deduplicates concurrent version probes and retries null uvx results sooner than 60s", async () => {
    let nowMs = 1_750_000_000_000;
    let uvxCalls = 0;
    let uvxTimeoutSeen = 0;
    let resolveProbe!: (value: string | null) => void;
    let nextResult: string | null = null;

    const collector = createVersionCollector(
      makeBaseDeps(tmpRoot, {
        now: () => nowMs,
        execVersionCmd: (cmd, args, timeoutMs) => {
          if (cmd === "pi") return Promise.resolve("1.8.0");
          if (cmd === "uvx" && args[0] === "myk-pi-tools@latest" && args[1] === "--version") {
            uvxCalls++;
            uvxTimeoutSeen = timeoutMs;
            if (uvxCalls === 1) {
              return new Promise<string | null>((resolve) => {
                resolveProbe = resolve;
              });
            }
            return Promise.resolve(nextResult);
          }
          return Promise.resolve(null);
        },
      }),
    );

    // Concurrent cache misses share one in-flight uvx probe.
    const p1 = collector();
    const p2 = collector();
    assert.equal(uvxCalls, 1);
    assert.equal(uvxTimeoutSeen, 15_000);
    resolveProbe(null);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.mykPiTools, null);
    assert.equal(r2.mykPiTools, null);

    // Null result stays cached briefly (< 10s), then retries after 10s.
    nowMs += 5_000;
    assert.equal((await collector()).mykPiTools, null);
    assert.equal(uvxCalls, 1);

    nextResult = "6.6.4";
    nowMs += 6_000;
    assert.equal((await collector()).mykPiTools, "6.6.4");
    assert.equal(uvxCalls, 2);

    // Resolved version stays cached for 60s.
    nowMs += 30_000;
    assert.equal((await collector()).mykPiTools, "6.6.4");
    assert.equal(uvxCalls, 2);
  });

  it("exposes statuspage autoRefresh metadata on /api/daemons and /api/status", async () => {
    const repoDir = path.join(tmpRoot, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const homeDir = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(homeDir, ".pi"), { recursive: true });

    const autoRefreshPayload = {
      enabled: true,
      interval_minutes: 10,
      running: false,
      last_run_at: "2026-12-14T12:00:00+00:00",
      next_run_at: "2026-12-14T12:10:00+00:00",
      last_error: "",
    };
    const runningRouter = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        homeDir,
        statuspagePort: 47145,
        probeLocalHttp: async (port, p) => {
          if (port === 47145 && p === "/api/health") {
            return {
              ok: true,
              status: 200,
              body: {
                service: "statuspage",
                status: "ok",
                port: 47145,
                bind: "127.0.0.1",
                pid: 4242,
                hub: true,
                repos: 2,
                auto_refresh: autoRefreshPayload,
              },
            };
          }
          return null;
        },
      }),
    );

    const daemonsRes = (await invokeRouter(runningRouter, { urlPath: `/api/daemons?cwd=${encodeURIComponent(repoDir)}` })).response.json();
    assert.equal(daemonsRes.statuspage.running, true);
    assert.deepEqual(daemonsRes.statuspage.autoRefresh, {
      enabled: true,
      intervalMinutes: 10,
      running: false,
      lastRunAt: "2026-12-14T12:00:00+00:00",
      nextRunAt: "2026-12-14T12:10:00+00:00",
      lastError: null,
    });

    const statusRes = (await invokeRouter(runningRouter, { urlPath: `/api/status?cwd=${encodeURIComponent(repoDir)}` })).response.json();
    assert.deepEqual(statusRes.daemons.statuspage.autoRefresh, daemonsRes.statuspage.autoRefresh);

    const settingsRes = (await invokeRouter(runningRouter, { urlPath: `/api/settings?cwd=${encodeURIComponent(repoDir)}&category=Dashboard` })).response.json();
    const arSetting = settingsRes.settings.find((s: { key: string }) => s.key === "statuspage_refresh_interval_minutes");
    assert.ok(arSetting, "statuspage_refresh_interval_minutes should appear in /api/settings");
    assert.equal(arSetting.effective, 10);
    assert.equal(arSetting.global_only, true);

    const stoppedRouter = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        homeDir,
        statuspagePort: 47145,
        probeLocalHttp: async () => null,
      }),
    );
    const stoppedDaemons = (await invokeRouter(stoppedRouter, { urlPath: `/api/daemons?cwd=${encodeURIComponent(repoDir)}` })).response.json();
    assert.equal(stoppedDaemons.statuspage.running, false);
    assert.equal(stoppedDaemons.statuspage.autoRefresh, null);
  });

  it("reads /api/discord guild state from discord.env and discord-state.json", async () => {
    const homeDir = path.join(tmpRoot, "discord-home");
    const piDir = path.join(homeDir, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "discord.env"),
      [
        "DISCORD_BOT_TOKEN=tok-1",
        "DISCORD_ALLOWED_USERS=111111111111111111",
        "DISCORD_GUILD_ID=999999999999999999",
        "DISCORD_CATEGORY_ID=222222222222222222",
        "DISCORD_ARCHIVE_CATEGORY_ID=333333333333333333",
        "DISCORD_ASK_CHANNEL_ID=444444444444444444",
        "DISCORD_PR_CHANNEL_ID=555555555555555555",
        "DISCORD_CHANNEL_CLEANUP=archive",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(piDir, "discord-state.json"),
      JSON.stringify({
        version: 2,
        users: {},
        guildAskChannel: {
          channelId: "444444444444444444",
          channelName: "ask-user",
          guildId: "999999999999999999",
          updatedAt: 1_750_000_000_000,
        },
        guildPrChannel: {
          channelId: "555555555555555555",
          channelName: "pr-ready",
          guildId: "999999999999999999",
          updatedAt: 1_750_000_000_000,
        },
        guildChannels: {
          "10:/repo/pi-config": {
            channelId: "ch-10",
            channelName: "main",
            projectName: "pi-config",
            categoryId: "222222222222222222",
            guildId: "999999999999999999",
            cwd: "/repo/pi-config",
            status: "active",
            updatedAt: 1_750_000_000_000,
          },
        },
      }),
      "utf8",
    );

    const fallbackRouter = createPidashApiRouter(
      makeBaseDeps(tmpRoot, { homeDir, env: { HOME: homeDir } }),
    );
    const { response } = await invokeRouter(fallbackRouter, { urlPath: "/api/discord" });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      enabled: true,
      mode: "guild",
      guildId: "999999999999999999",
      activeCategoryId: "222222222222222222",
      archiveCategoryId: "333333333333333333",
      askChannelId: "444444444444444444",
      askChannelName: "ask-user",
      prChannelId: "555555555555555555",
      prChannelName: "pr-ready",
      prAlertsEnabled: true,
      cleanupMode: "archive",
      askDelayMinutes: 1,
      voiceSttConfigured: false,
      voiceSttBackend: null,
      voiceSttModel: null,
      commands: [],
      mappedSessions: [
        {
          sessionId: "10:/repo/pi-config",
          channelId: "ch-10",
          channelName: "main",
          projectName: "pi-config",
          categoryId: "222222222222222222",
          status: "active",
        },
      ],
      mappedSubagents: [],
    });
  });

  it("never exposes bot token, allowlist IDs, or private prompt text on /api/discord", async () => {
    const homeDir = path.join(tmpRoot, "discord-secrets-home");
    const piDir = path.join(homeDir, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "discord.env"),
      [
        "DISCORD_BOT_TOKEN=SUPER_SECRET_BOT_TOKEN_NEVER_LEAK",
        "DISCORD_ALLOWED_USERS=111111111111111111",
        "DISCORD_GUILD_ID=999999999999999999",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(piDir, "discord-state.json"),
      JSON.stringify({
        version: 2,
        users: {
          "111111111111111111": {
            watchedSessionId: "10:/repo/secret",
            responseChannelId: "dm-1",
            lastPrompts: { "10:/repo/secret": { text: "PRIVATE_PROMPT_SECRET", hadImages: false, truncated: false } },
            updatedAt: 1_750_000_000_000,
          },
        },
      }),
      "utf8",
    );

    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, { homeDir, env: { HOME: homeDir } }),
    );
    const { response } = await invokeRouter(router, { urlPath: "/api/discord" });
    assert.equal(response.statusCode, 200);
    assert.ok(!response.bodyText.includes("SUPER_SECRET_BOT_TOKEN_NEVER_LEAK"));
    assert.ok(!response.bodyText.includes("PRIVATE_PROMPT_SECRET"));
    assert.ok(!response.bodyText.includes("111111111111111111"));
  });

  it("redacts Discord guild and channel mappings for non-loopback remote callers", async () => {
    const emptyHome = path.join(tmpRoot, "remote-discord-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    const lanRouter = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        homeDir: emptyHome,
        env: { HOME: emptyHome },
        getBind: () => "0.0.0.0",
        getDiscordStatus: () => ({
          enabled: true,
          mode: "guild",
          guildId: "g-private",
          activeCategoryId: "cat-private",
          archiveCategoryId: "arch-private",
          askChannelId: "ask-private",
          askChannelName: "ask-user",
          prChannelId: "pr-private",
          prChannelName: "pr-ready",
          prAlertsEnabled: true,
          cleanupMode: "archive",
          mappedSessions: [
            {
              sessionId: "10:/secret/repo",
              channelId: "c-1",
              channelName: "main",
              projectName: "secret-repo",
              categoryId: "cat-private",
              status: "active",
            },
          ],
          mappedSubagents: [
            {
              sessionId: "sub-1",
              parentSessionId: "10:/secret/repo",
              parentChannelId: "c-1",
              threadId: "th-1",
              threadName: "worker · secret",
              status: "active",
            },
          ],
        }),
      }),
    );

    const remoteRes = await invokeRouter(lanRouter, {
      urlPath: "/api/discord",
      remoteAddress: "192.168.1.50",
      host: "192.168.1.10:19190",
    });
    assert.equal(remoteRes.response.statusCode, 200);
    const remoteDiscord = remoteRes.response.json();
    assert.equal(remoteDiscord.enabled, true);
    assert.equal(remoteDiscord.guildId, "g-private");
    assert.equal(remoteDiscord.mappedSessions.length, 1);
    assert.equal(remoteDiscord.mappedSubagents.length, 1);
  });

  it("reports disabled /api/discord state when no bot token is configured", async () => {
    const emptyHome = path.join(tmpRoot, "empty-discord-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    const disabledRouter = createPidashApiRouter(
      makeBaseDeps(tmpRoot, { homeDir: emptyHome, env: { HOME: emptyHome } }),
    );
    const disabled = (await invokeRouter(disabledRouter, { urlPath: "/api/discord" })).response.json();
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.mode, "disabled");
    assert.deepEqual(disabled.mappedSessions, []);
  });

  it("reports disabled /api/discord state when DISCORD_GUILD_ID is missing (dedicated server mode only)", async () => {
    const noGuildHome = path.join(tmpRoot, "no-guild-discord-home");
    const piDir = path.join(noGuildHome, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "discord.env"),
      [
        "DISCORD_BOT_TOKEN=tok-no-guild",
        "DISCORD_ALLOWED_USERS=111111111111111111",
      ].join("\n"),
      "utf8",
    );
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, { homeDir: noGuildHome, env: { HOME: noGuildHome } }),
    );
    const data = (await invokeRouter(router, { urlPath: "/api/discord" })).response.json();
    assert.equal(data.enabled, false);
    assert.equal(data.mode, "disabled");
    assert.equal(data.guildId, null);
    assert.deepEqual(data.mappedSessions, []);
  });

  it("prefers live getDiscordStatus provider on /api/discord", async () => {
    const emptyHome = path.join(tmpRoot, "live-discord-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    const liveRouter = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        homeDir: emptyHome,
        env: { HOME: emptyHome },
        getDiscordStatus: () => ({
          enabled: true,
          mode: "guild",
          guildId: "g-live",
          activeCategoryId: "cat-live",
          archiveCategoryId: "cat-arch",
          askChannelId: "ask-live",
          askChannelName: "ask-user",
          prChannelId: "pr-live",
          prChannelName: "pr-ready",
          prAlertsEnabled: true,
          cleanupMode: "delete",
          commands: ["model", "thinking", "tasks", "afk"],
          mappedSessions: [
            {
              sessionId: "s-1",
              channelId: "c-1",
              channelName: "main",
              projectName: "demo",
              categoryId: "cat-live",
              status: "active",
            },
          ],
          mappedSubagents: [
            {
              sessionId: "sub-live",
              parentSessionId: "s-1",
              parentChannelId: "c-1",
              threadId: "th-live",
              threadName: "git-expert · Push",
              status: "active",
            },
          ],
        }),
      }),
    );
    const live = (await invokeRouter(liveRouter, { urlPath: "/api/discord" })).response.json();
    assert.equal(live.guildId, "g-live");
    assert.equal(live.askChannelId, "ask-live");
    assert.equal(live.askChannelName, "ask-user");
    assert.equal(live.prChannelId, "pr-live");
    assert.equal(live.prChannelName, "pr-ready");
    assert.equal(live.prAlertsEnabled, true);
    assert.equal(live.cleanupMode, "delete");
    assert.deepEqual(live.commands, ["model", "thinking", "tasks", "afk"]);
    assert.equal(live.mappedSessions.length, 1);
    assert.equal(live.mappedSubagents.length, 1);
    assert.equal(live.mappedSubagents[0]?.threadId, "th-live");
    assert.equal(live.askDelayMinutes, 1);
  });

  it("exposes worktrees, usage, settings, mcp, coms, memory commands on /api/discord from DISCORD_SLASH_COMMAND_NAMES", async () => {
    const emptyHome = path.join(tmpRoot, "live-discord-commands-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    const liveRouter = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        homeDir: emptyHome,
        env: { HOME: emptyHome },
        getDiscordStatus: () => ({
          enabled: true,
          mode: "guild",
          guildId: "g-live",
          activeCategoryId: null,
          archiveCategoryId: null,
          askChannelId: null,
          askChannelName: null,
          prChannelId: null,
          prChannelName: null,
          prAlertsEnabled: false,
          cleanupMode: "delete",
          askDelayMinutes: 1,
          voiceSttConfigured: false,
          voiceSttBackend: null,
          voiceSttModel: null,
          commands: [...DISCORD_SLASH_COMMAND_NAMES],
          mappedSessions: [],
          mappedSubagents: [],
        }),
      }),
    );
    const live = (await invokeRouter(liveRouter, { urlPath: "/api/discord" })).response.json();
    assert.ok(live.commands.includes("worktrees"));
    assert.ok(live.commands.includes("usage"));
    assert.ok(live.commands.includes("settings"));
    assert.ok(live.commands.includes("mcp"));
    assert.ok(live.commands.includes("coms"));
    assert.ok(live.commands.includes("memory"));
  });

  it("reads askDelayMinutes on /api/discord from global settings", async () => {
    const homeDir = path.join(tmpRoot, "discord-delay-global");
    const piDir = path.join(homeDir, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "pi-config-settings.json"),
      JSON.stringify({ discord_ask_delay_minutes: 4 }),
      "utf8",
    );

    const fromGlobal = (
      await invokeRouter(
        createPidashApiRouter(makeBaseDeps(tmpRoot, { homeDir, env: { HOME: homeDir } })),
        { urlPath: "/api/discord" },
      )
    ).response.json();
    assert.equal(fromGlobal.askDelayMinutes, 4);
  });

  it("prefers PI_DISCORD_ASK_DELAY_MINUTES env over global settings on /api/discord", async () => {
    const homeDir = path.join(tmpRoot, "discord-delay-env");
    const piDir = path.join(homeDir, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "pi-config-settings.json"),
      JSON.stringify({ discord_ask_delay_minutes: 4 }),
      "utf8",
    );

    const fromEnv = (
      await invokeRouter(
        createPidashApiRouter(
          makeBaseDeps(tmpRoot, { homeDir, env: { HOME: homeDir, PI_DISCORD_ASK_DELAY_MINUTES: "0" } }),
        ),
        { urlPath: "/api/discord" },
      )
    ).response.json();
    assert.equal(fromEnv.askDelayMinutes, 0);
  });

  it("resolves project discord_ask_delay_minutes override on /api/discord?cwd=<repo>", async () => {
    const homeDir = path.join(tmpRoot, "discord-delay-proj-home");
    const projDir = path.join(tmpRoot, "discord-delay-proj-repo");
    fs.mkdirSync(path.join(homeDir, ".pi"), { recursive: true });
    fs.mkdirSync(path.join(projDir, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ discord_ask_delay_minutes: 5 }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ discord_ask_delay_minutes: 0 }),
      "utf8",
    );

    const fromProject = (
      await invokeRouter(
        createPidashApiRouter(makeBaseDeps(tmpRoot, { homeDir, env: { HOME: homeDir } })),
        { urlPath: `/api/discord?cwd=${encodeURIComponent(projDir)}` },
      )
    ).response.json();
    assert.equal(fromProject.askDelayMinutes, 0);
  });

  it("preserves live getDiscordStatus askDelayMinutes on /api/discord", async () => {
    const homeDir = path.join(tmpRoot, "discord-delay-live");
    fs.mkdirSync(homeDir, { recursive: true });

    const fromLive = (
      await invokeRouter(
        createPidashApiRouter(
          makeBaseDeps(tmpRoot, {
            homeDir,
            env: { HOME: homeDir },
            getDiscordStatus: () => ({
              enabled: true,
              mode: "guild",
              guildId: "g-live",
              activeCategoryId: null,
              archiveCategoryId: null,
              askChannelId: null,
              askChannelName: null,
              prChannelId: null,
              prChannelName: null,
              prAlertsEnabled: false,
              cleanupMode: "delete",
              askDelayMinutes: 7,
              mappedSessions: [],
              mappedSubagents: [],
            }),
          }),
        ),
        { urlPath: "/api/discord" },
      )
    ).response.json();
    assert.equal(fromLive.askDelayMinutes, 7);
  });

  it("exposes sanitized HTTP voice STT status on /api/discord without leaking API keys or URLs", async () => {
    const voiceHome = path.join(tmpRoot, "voice-http-home");
    fs.mkdirSync(path.join(voiceHome, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(voiceHome, ".pi", "discord.env"),
      [
        "DISCORD_BOT_TOKEN=bot-token-dummy", // pragma: allowlist secret
        "DISCORD_GUILD_ID=987654321",
        "DISCORD_ALLOWED_USERS=123456",
        "DISCORD_VOICE_STT_URL=https://private-stt.internal/v1/audio/transcriptions?token=url-dummy-999", // pragma: allowlist secret
        "DISCORD_VOICE_STT_API_KEY=voice-dummy-never-leak", // pragma: allowlist secret
      ].join("\n"),
    );
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, { homeDir: voiceHome, env: { HOME: voiceHome } }),
    );
    const { response } = await invokeRouter(router, { urlPath: "/api/discord" });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.voiceSttConfigured, true);
    assert.equal(body.voiceSttBackend, "http");
    assert.equal(body.voiceSttModel, "whisper-1");
    assert.ok(!response.bodyText.includes("voice-dummy-never-leak"));
    assert.ok(!response.bodyText.includes("url-dummy-999"));
    assert.ok(!response.bodyText.includes("private-stt.internal"));
  });

  it("exposes sanitized Gemini voice STT fields on /api/discord without leaking API keys", async () => {
    const geminiHome = path.join(tmpRoot, "voice-gemini-home");
    fs.mkdirSync(path.join(geminiHome, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(geminiHome, ".pi", "discord.env"),
      [
        "DISCORD_BOT_TOKEN=bot-token-dummy", // pragma: allowlist secret
        "DISCORD_GUILD_ID=987654321",
        "DISCORD_ALLOWED_USERS=123456",
        "DISCORD_VOICE_STT_PROVIDER=gemini",
        "DISCORD_VOICE_STT_API_KEY=gemini-dummy-never-leak", // pragma: allowlist secret
        "DISCORD_VOICE_STT_MODEL=gemini-2.5-flash",
      ].join("\n"),
    );
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, { homeDir: geminiHome, env: { HOME: geminiHome } }),
    );
    const { response } = await invokeRouter(router, { urlPath: "/api/discord" });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.voiceSttConfigured, true);
    assert.equal(body.voiceSttBackend, "gemini");
    assert.equal(body.voiceSttModel, "gemini-2.5-flash");
    assert.ok(!response.bodyText.includes("gemini-dummy-never-leak"));
  });

  it("redacts voiceSttModel on /api/discord for non-loopback remote callers", async () => {
    const emptyHome = path.join(tmpRoot, "voice-remote-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    const lanRouter = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        homeDir: emptyHome,
        env: { HOME: emptyHome },
        getBind: () => "0.0.0.0",
        getDiscordStatus: () => ({
          enabled: true,
          mode: "guild",
          guildId: "g-private",
          activeCategoryId: null,
          archiveCategoryId: null,
          askChannelId: null,
          askChannelName: null,
          prChannelId: null,
          prChannelName: null,
          prAlertsEnabled: false,
          cleanupMode: "delete",
          voiceSttConfigured: true,
          voiceSttBackend: "gemini",
          voiceSttModel: "gemini-2.5-flash",
          mappedSessions: [],
          mappedSubagents: [],
        }),
      }),
    );
    const remoteRes = await invokeRouter(lanRouter, {
      urlPath: "/api/discord",
      remoteAddress: "192.168.1.50",
      host: "192.168.1.10:19190",
    });
    assert.equal(remoteRes.response.statusCode, 200);
    const body = remoteRes.response.json();
    assert.equal(body.voiceSttConfigured, true);
    assert.equal(body.voiceSttBackend, "gemini");
    assert.equal(body.voiceSttModel, "gemini-2.5-flash");
  });

  it("ignores ambient provider API keys on /api/discord", async () => {
    const ambientHome = path.join(tmpRoot, "voice-ambient-home");
    fs.mkdirSync(path.join(ambientHome, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(ambientHome, ".pi", "discord.env"),
      "DISCORD_BOT_TOKEN=bot-token\nDISCORD_GUILD_ID=987654321\nDISCORD_ALLOWED_USERS=123456\n", // pragma: allowlist secret
    );
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        homeDir: ambientHome,
        env: {
          HOME: ambientHome,
          OPENAI_API_KEY: "ambient-openai-key", // pragma: allowlist secret
          GEMINI_API_KEY: "ambient-gemini-key", // pragma: allowlist secret
        },
      }),
    );
    const body = (await invokeRouter(router, { urlPath: "/api/discord" })).response.json();
    assert.equal(body.voiceSttConfigured, false);
    assert.equal(body.voiceSttBackend, null);
    assert.equal(body.voiceSttModel, null);
  });

  it("exposes sanitized CLI voice STT status on /api/discord without leaking the command string", async () => {
    const cliHome = path.join(tmpRoot, "voice-cli-home");
    fs.mkdirSync(path.join(cliHome, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(cliHome, ".pi", "discord.env"),
      [
        "DISCORD_BOT_TOKEN=bot-token-dummy", // pragma: allowlist secret
        "DISCORD_GUILD_ID=987654321",
        "DISCORD_ALLOWED_USERS=123456",
        "DISCORD_VOICE_STT_CMD=/opt/custom-whisper/bin/whisper-cli -m /private/model.bin -f {file}",
      ].join("\n"),
    );
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, { homeDir: cliHome, env: { HOME: cliHome } }),
    );
    const { response } = await invokeRouter(router, { urlPath: "/api/discord" });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.voiceSttConfigured, true);
    assert.equal(body.voiceSttBackend, "cli");
    assert.equal(body.voiceSttModel, null);
    assert.ok(!response.bodyText.includes("custom-whisper"));
    assert.ok(!response.bodyText.includes("/private/model.bin"));
  });

  it("reports voiceSttConfigured false on /api/discord when no STT backend is configured", async () => {
    const noVoiceHome = path.join(tmpRoot, "voice-none-home");
    fs.mkdirSync(path.join(noVoiceHome, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(noVoiceHome, ".pi", "discord.env"),
      "DISCORD_BOT_TOKEN=bot-token\nDISCORD_GUILD_ID=987654321\nDISCORD_ALLOWED_USERS=123456\n", // pragma: allowlist secret
    );
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, { homeDir: noVoiceHome, env: { HOME: noVoiceHome } }),
    );
    const body = (await invokeRouter(router, { urlPath: "/api/discord" })).response.json();
    assert.equal(body.voiceSttConfigured, false);
    assert.equal(body.voiceSttBackend, null);
    assert.equal(body.voiceSttModel, null);
  });

  it("expands explicit ${GEMINI_API_KEY} in discord.env on /api/discord without leaking the secret", async () => {
    const refHome = path.join(tmpRoot, "voice-env-ref-home");
    fs.mkdirSync(path.join(refHome, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(refHome, ".pi", "discord.env"),
      [
        "DISCORD_BOT_TOKEN=bot-token-dummy", // pragma: allowlist secret
        "DISCORD_GUILD_ID=987654321",
        "DISCORD_ALLOWED_USERS=123456",
        "DISCORD_VOICE_STT_PROVIDER=gemini",
        "DISCORD_VOICE_STT_API_KEY=${GEMINI_API_KEY}",
        "DISCORD_VOICE_STT_MODEL=gemini-2.5-flash",
      ].join("\n"),
    );
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        homeDir: refHome,
        env: {
          HOME: refHome,
          GEMINI_API_KEY: "gemini-ref-secret-never-leak", // pragma: allowlist secret
        },
      }),
    );
    const { response } = await invokeRouter(router, { urlPath: "/api/discord" });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.voiceSttConfigured, true);
    assert.equal(body.voiceSttBackend, "gemini");
    assert.equal(body.voiceSttModel, "gemini-2.5-flash");
    assert.ok(!response.bodyText.includes("gemini-ref-secret-never-leak"));
  });

  it("exposes persisted and live headerMessageId on /api/discord and redacts for remote callers (#1828)", async () => {
    const homeDir = path.join(tmpRoot, "discord-header-home");
    const piDir = path.join(homeDir, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "discord.env"),
      ["DISCORD_BOT_TOKEN=tok-h", "DISCORD_ALLOWED_USERS=111111111111111111", "DISCORD_GUILD_ID=999999999999999999"].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(piDir, "discord-state.json"),
      JSON.stringify({
        version: 2,
        users: {},
        guildChannels: {
          "20:/repo/pi-config": {
            channelId: "ch-20",
            channelName: "pi-config",
            projectName: "pi-config",
            categoryId: "cat-20",
            headerMessageId: "msg-header-20",
            guildId: "999999999999999999",
            status: "active",
            updatedAt: 1_750_000_000_000,
          },
        },
      }),
      "utf8",
    );

    const localRouter = createPidashApiRouter(
      makeBaseDeps(tmpRoot, { homeDir, env: { HOME: homeDir }, getBind: () => "0.0.0.0" }),
    );
    const localData = (await invokeRouter(localRouter, { urlPath: "/api/discord" })).response.json();
    assert.equal(localData.mappedSessions[0]?.headerMessageId, "msg-header-20");

    const remoteRes = await invokeRouter(localRouter, {
      urlPath: "/api/discord",
      remoteAddress: "192.168.1.44",
      host: "192.168.1.10:19190",
    });
    assert.equal(remoteRes.response.statusCode, 200);
    assert.equal(remoteRes.response.json().mappedSessions[0]?.headerMessageId, "msg-header-20");
  });

  it("exposes the five turn/session control slash commands on loopback /api/discord (#1845)", async () => {
    const emptyHome = path.join(tmpRoot, "discord-turn-controls-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    const newCommands = ["steer", "followup", "undo", "redo", "new-session"];
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        homeDir: emptyHome,
        env: { HOME: emptyHome },
        getBind: () => "0.0.0.0",
        getDiscordStatus: () => ({
          enabled: true,
          mode: "guild",
          guildId: "g-1845",
          activeCategoryId: "cat-1845",
          archiveCategoryId: null,
          askChannelId: null,
          askChannelName: null,
          prChannelId: null,
          prChannelName: null,
          prAlertsEnabled: false,
          cleanupMode: "delete",
          commands: ["status", "stop", ...newCommands],
          mappedSessions: [],
          mappedSubagents: [],
        }),
      }),
    );

    const localData = (await invokeRouter(router, { urlPath: "/api/discord" })).response.json();
    for (const cmd of newCommands) {
      assert.ok(localData.commands.includes(cmd), `expected /api/discord commands to include ${cmd}`);
    }
  });

  it("exposes registered slash commands on /api/discord for LAN callers when bound to 0.0.0.0 (#1845)", async () => {
    const emptyHome = path.join(tmpRoot, "discord-turn-controls-remote");
    fs.mkdirSync(emptyHome, { recursive: true });
    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        homeDir: emptyHome,
        env: { HOME: emptyHome },
        getBind: () => "0.0.0.0",
        getDiscordStatus: () => ({
          enabled: true,
          mode: "guild",
          guildId: "g-1845",
          activeCategoryId: "cat-1845",
          archiveCategoryId: null,
          askChannelId: null,
          askChannelName: null,
          prChannelId: null,
          prChannelName: null,
          prAlertsEnabled: false,
          cleanupMode: "delete",
          commands: ["steer", "followup", "undo", "redo", "new-session"],
          mappedSessions: [],
          mappedSubagents: [],
        }),
      }),
    );

    const remoteRes = await invokeRouter(router, {
      urlPath: "/api/discord",
      remoteAddress: "192.168.1.44",
      host: "192.168.1.10:19190",
    });
    assert.equal(remoteRes.response.statusCode, 200);
    assert.deepEqual(remoteRes.response.json().commands, ["steer", "followup", "undo", "redo", "new-session"]);
  });

  function setupDecisionModelRouter() {
    const repoDir = path.join(tmpRoot, "decision-model-repo");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        decision_model_enabled: true,
        decision_model_provider: "google",
        decision_model_id: "gemini-decision-2",
        decision_model_timeout_ms: 3000,
      }),
      "utf8",
    );
    clearSettingsCache();

    const clients = new Map<string, any>([
      [
        "s-dm-1",
        {
          session: {
            sessionId: "s-dm-1",
            pid: 1001,
            cwd: repoDir,
            projectRoot: repoDir,
            branch: "main",
            model: "gemini-2.5-pro",
            startedAt: "2026-12-17T10:00:00.000Z",
            lastActivity: Date.now(),
            active: true,
            decisionModelStats: {
              calls: 5,
              flagged: 2,
              fallbacks: 1,
              totalLatencyMs: 950,
              avgLatencyMs: 190,
              totalInputTokens: 4200,
              totalTokens: 4200,
              costUsd: 0.00042,
              lastError: "HTTP 503: temporary outage",
              lastUpdatedAt: "2026-12-17T10:05:00.000Z",
              advisorPreGate: {
                skippedClean: 4,
                escalated: 1,
                fallbacks: 0,
                estimatedTokensSaved: 1800,
                lastAttribution: "[decision-model: google/gemini-decision-2 · skip-clean]",
                lastDecisionAt: "2026-12-17T10:05:00.000Z",
              },
              agentRouter: {
                classifications: 3,
                agreements: 2,
                suggestions: 1,
                fallbacks: 0,
                lastSuggestedAgent: "ts-expert",
                lastConfidence: 0.89,
                lastAttribution: "[decision-model: google/gemini-decision-2 · suggest:ts-expert]",
                lastRoutedAt: "2026-12-17T10:04:00.000Z",
              },
              bashCalls: 3,
              bashBlocks: 1,
              bashFallbacks: 1,
              injectionScans: 2,
              injectionDetections: 1,
              injectionFallbacks: 0,
              memoryTelemetry: {
                contradictionVerifications: 4,
                contradictionsDetected: 1,
                standingRejections: 2,
                blockedInjectionWrites: 1,
                skippedTrivialDreams: 2,
                filteredNoiseProcedures: 5,
                promotionClassifications: 3,
              },
            },
          },
        },
      ],
      [
        "s-dm-peer",
        {
          session: {
            sessionId: "s-dm-peer",
            pid: 1002,
            cwd: repoDir,
            projectRoot: repoDir,
            branch: "feat/x",
            model: "gemini-2.5-pro",
            startedAt: "2026-12-17T10:01:00.000Z",
            lastActivity: Date.now(),
            active: true,
            supervisedPeer: true,
            decisionModelStats: {
              calls: 3,
              flagged: 1,
              fallbacks: 0,
              totalLatencyMs: 650,
              avgLatencyMs: 216.67,
              totalInputTokens: 1800,
              totalTokens: 1800,
              costUsd: 0.00018,
              lastError: null,
              lastUpdatedAt: "2026-12-17T10:06:00.000Z",
              advisorPreGate: {
                skippedClean: 2,
                escalated: 1,
                fallbacks: 1,
                estimatedTokensSaved: 950,
                lastAttribution: "[decision-model: google/gemini-decision-2 · escalate]",
                lastDecisionAt: "2026-12-17T10:06:00.000Z",
              },
              agentRouter: {
                classifications: 2,
                agreements: 1,
                suggestions: 1,
                fallbacks: 1,
                lastSuggestedAgent: "python-expert",
                lastConfidence: 0.92,
                lastAttribution: "[decision-model: google/gemini-decision-2 · route:python-expert]",
                lastRoutedAt: "2026-12-17T10:06:00.000Z",
              },
              bashCalls: 2,
              bashBlocks: 1,
              bashFallbacks: 0,
              injectionScans: 1,
              injectionDetections: 0,
              injectionFallbacks: 1,
              memoryTelemetry: {
                contradictionVerifications: 2,
                contradictionsDetected: 1,
                standingRejections: 0,
                blockedInjectionWrites: 1,
                skippedTrivialDreams: 1,
                filteredNoiseProcedures: 3,
                promotionClassifications: 1,
              },
            },
          },
        },
      ],
    ]);

    const fakeGeminiKey = "AIza" + "SySuperSecretMustNeverAppearInApi1234";
    const router = createPidashApiRouter(
      makeBaseDeps(repoDir, {
        getBind: () => "0.0.0.0",
        getPiClients: () => clients,
        env: { GEMINI_API_KEY: fakeGeminiKey },
      }),
    );
    return { repoDir, fakeGeminiKey, router };
  }

  it("serves /api/decision-model config and aggregated runtime stats without leaking secrets or supervised peers to remote callers (#1857)", async () => {
    const { repoDir, fakeGeminiKey, router } = setupDecisionModelRouter();

    const dmRes = await invokeRouter(router, {
      urlPath: `/api/decision-model?cwd=${encodeURIComponent(repoDir)}`,
    });
    assert.equal(dmRes.response.statusCode, 200);
    assert.equal(dmRes.response.bodyText.includes(fakeGeminiKey), false);
    const dm = dmRes.response.json();
    assert.equal(dm.enabled, true);
    assert.equal(dm.configured, true);
    assert.equal(dm.provider, "google");
    assert.equal(dm.modelId, "gemini-decision-2");
    assert.equal(dm.timeoutMs, 3000);
    assert.equal(dm.stats.calls, 8);
    assert.equal(dm.stats.flagged, 3);
    assert.equal(dm.stats.fallbacks, 1);
    assert.equal(dm.stats.avgLatencyMs, 200);
    assert.equal(dm.stats.totalInputTokens, 6000);
    assert.equal(dm.stats.costUsd, 0.0006);
    assert.equal(dm.stats.lastError, "HTTP 503: temporary outage");
    assert.equal(dm.advisorPreGate.skippedClean, 6);
    assert.equal(dm.advisorPreGate.escalated, 2);
    assert.equal(dm.advisorPreGate.fallbacks, 1);
    assert.equal(dm.advisorPreGate.estimatedTokensSaved, 2750);
    assert.equal(dm.advisorPreGate.lastAttribution, "[decision-model: google/gemini-decision-2 · escalate]");
    assert.equal(dm.agentRouter.classifications, 5);
    assert.equal(dm.agentRouter.agreements, 3);
    assert.equal(dm.agentRouter.suggestions, 2);
    assert.equal(dm.agentRouter.fallbacks, 1);
    assert.equal(dm.agentRouter.lastSuggestedAgent, "python-expert");
    assert.equal(dm.agentRouter.lastConfidence, 0.92);
    assert.equal(dm.stats.bashCalls, 5);
    assert.equal(dm.stats.bashBlocks, 2);
    assert.equal(dm.stats.bashFallbacks, 1);
    assert.equal(dm.stats.injectionScans, 3);
    assert.equal(dm.stats.injectionDetections, 1);
    assert.equal(dm.stats.injectionFallbacks, 1);
    assert.equal(dm.memoryTelemetry.contradictionVerifications, 6);
    assert.equal(dm.memoryTelemetry.contradictionsDetected, 2);
    assert.equal(dm.memoryTelemetry.blockedInjectionWrites, 2);
    assert.equal(dm.memoryTelemetry.skippedTrivialDreams, 3);
    assert.equal(dm.memoryTelemetry.filteredNoiseProcedures, 8);
    assert.equal(dm.memoryTelemetry.promotionClassifications, 4);

    // /api/memory also surfaces decision-model memory telemetry
    const memRes = await invokeRouter(router, {
      urlPath: `/api/memory?cwd=${encodeURIComponent(repoDir)}`,
    });
    assert.equal(memRes.response.statusCode, 200);
    const memBody = memRes.response.json();
    assert.equal(memBody.decisionModel.telemetry.skippedTrivialDreams, 3);
    assert.equal(memBody.decisionModel.telemetry.filteredNoiseProcedures, 8);
    assert.equal(memBody.decisionModel.telemetry.contradictionVerifications, 6);
    assert.equal(memBody.decisionModel.telemetry.blockedInjectionWrites, 2);

    // LAN caller on explicitly non-loopback bind (0.0.0.0) gets full aggregated stats without leaking secrets
    const remoteDmRes = await invokeRouter(router, {
      urlPath: `/api/decision-model?cwd=${encodeURIComponent(repoDir)}`,
      remoteAddress: "192.168.1.44",
      host: "192.168.1.10:19190",
    });
    assert.equal(remoteDmRes.response.statusCode, 200);
    assert.equal(remoteDmRes.response.bodyText.includes(fakeGeminiKey), false);
    assert.equal(remoteDmRes.response.json().stats.calls, 8);
    assert.equal(remoteDmRes.response.json().advisorPreGate.skippedClean, 6);
    assert.equal(remoteDmRes.response.json().agentRouter.classifications, 5);
  });

  it("isolates /api/decision-model counters per project without leaking unrelated project stats (#1857, #1858)", async () => {
    const { router } = setupDecisionModelRouter();
    const otherRepoDir = path.join(tmpRoot, "unrelated-repo");
    fs.mkdirSync(otherRepoDir, { recursive: true });
    const otherDmRes = await invokeRouter(router, {
      urlPath: `/api/decision-model?cwd=${encodeURIComponent(otherRepoDir)}`,
    });
    assert.equal(otherDmRes.response.statusCode, 200);
    const otherDm = otherDmRes.response.json();
    assert.equal(otherDm.stats.calls, 0);
    assert.equal(otherDm.stats.totalInputTokens, 0);
    assert.equal(otherDm.stats.costUsd, 0);
    assert.equal(otherDm.stats.bashCalls, 0);
    assert.equal(otherDm.stats.bashBlocks, 0);
    assert.equal(otherDm.stats.bashFallbacks, 0);
    assert.equal(otherDm.stats.injectionScans, 0);
    assert.equal(otherDm.stats.injectionDetections, 0);
    assert.equal(otherDm.stats.injectionFallbacks, 0);
    assert.equal(otherDm.stats.lastError, null);
    assert.equal(otherDm.advisorPreGate.skippedClean, 0);
    assert.equal(otherDm.agentRouter.classifications, 0);
    assert.equal(otherDm.memoryTelemetry.skippedTrivialDreams, 0);
  });

  it("includes decision_model summary on /api/security (#1857, #1858)", async () => {
    const { repoDir, router } = setupDecisionModelRouter();
    const secRes = await invokeRouter(router, {
      urlPath: `/api/security?cwd=${encodeURIComponent(repoDir)}`,
    });
    assert.equal(secRes.response.statusCode, 200);
    const sec = secRes.response.json();
    assert.equal(sec.decision_model.enabled, true);
    assert.equal(sec.decision_model.configured, true);
    assert.equal(sec.decision_model.provider, "google");
    assert.equal(sec.decision_model.modelId, "gemini-decision-2");
    assert.equal(sec.decision_model.calls, 8);
    assert.equal(sec.decision_model.flagged, 3);
    assert.equal(sec.decision_model.fallbacks, 1);
    assert.equal(sec.advisor.preGate.skippedClean, 6);
    assert.equal(sec.decision_model.advisorPreGate.estimatedTokensSaved, 2750);
    assert.equal(sec.decision_model.agentRouter.classifications, 5);
    assert.equal(sec.decision_model.bashCalls, 5);
    assert.equal(sec.decision_model.bashBlocks, 2);
    assert.equal(sec.decision_model.bashFallbacks, 1);
    assert.equal(sec.decision_model.injectionScans, 3);
    assert.equal(sec.decision_model.injectionDetections, 1);
    assert.equal(sec.decision_model.injectionFallbacks, 1);
  });

  it("includes decisionModel summary and all four Decision Model keys on /api/settings (#1857)", async () => {
    const { repoDir, router } = setupDecisionModelRouter();
    const setRes = await invokeRouter(router, {
      urlPath: `/api/settings?cwd=${encodeURIComponent(repoDir)}`,
    });
    assert.equal(setRes.response.statusCode, 200);
    const setData = setRes.response.json();
    assert.deepEqual(setData.decisionModel, {
      enabled: true,
      configured: true,
      provider: "google",
      modelId: "gemini-decision-2",
      timeoutMs: 3000,
    });
    for (const key of [
      "decision_model_enabled",
      "decision_model_provider",
      "decision_model_id",
      "decision_model_timeout_ms",
    ]) {
      const entry = setData.settings.find((s: any) => s.key === key);
      assert.ok(entry, `expected ${key} in /api/settings`);
      assert.equal(entry.category, "Decision Model");
      assert.equal("terminal_only" in entry, false);
    }
  });

  it("exposes decision model picker metadata on /api/settings (#2060)", async () => {
    const { repoDir, router } = setupDecisionModelRouter();
    const setRes = await invokeRouter(router, {
      urlPath: `/api/settings?cwd=${encodeURIComponent(repoDir)}`,
    });
    assert.equal(setRes.response.statusCode, 200);
    const setData = setRes.response.json();
    assert.ok(Array.isArray(setData.pickers?.providers));
    assert.ok(setData.pickers.providers.includes("decision_model_provider"));
    assert.ok(Array.isArray(setData.pickers?.models));
    assert.ok(setData.pickers.models.includes("decision_model_id"));
    assert.equal(setData.pickers?.pairedModelKeys?.decision_model_provider, "decision_model_id");
  });

  it("includes decisionModel stats on /api/status (#1857)", async () => {
    const { repoDir, router } = setupDecisionModelRouter();
    const statusRes = await invokeRouter(router, {
      urlPath: `/api/status?cwd=${encodeURIComponent(repoDir)}`,
    });
    assert.equal(statusRes.response.statusCode, 200);
    assert.equal(statusRes.response.json().decisionModel.stats.calls, 8);
  });

  it("reflects live settings edits on /api/decision-model immediately without waiting for cache TTL (#1857 E2E T08)", async () => {
    const { repoDir, router } = setupDecisionModelRouter();

    const beforeRes = await invokeRouter(router, {
      urlPath: `/api/decision-model?cwd=${encodeURIComponent(repoDir)}`,
    });
    assert.equal(beforeRes.response.statusCode, 200);
    assert.equal(beforeRes.response.json().timeoutMs, 3000);
    assert.equal(beforeRes.response.json().provider, "google");

    // Mutate settings file on disk WITHOUT calling clearSettingsCache()
    const settingsPath = path.join(repoDir, ".pi", "pi-config-settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        decision_model_enabled: false,
        decision_model_provider: "openrouter",
        decision_model_id: "google/gemini-decision-2",
        decision_model_timeout_ms: 4500,
      }),
      "utf8",
    );
    const futureTime = new Date(Date.now() + 2000);
    fs.utimesSync(settingsPath, futureTime, futureTime);

    const afterRes = await invokeRouter(router, {
      urlPath: `/api/decision-model?cwd=${encodeURIComponent(repoDir)}`,
    });
    assert.equal(afterRes.response.statusCode, 200);
    const after = afterRes.response.json();
    assert.equal(after.enabled, false);
    assert.equal(after.provider, "openrouter");
    assert.equal(after.modelId, "google/gemini-decision-2");
    assert.equal(after.timeoutMs, 4500);
  });

  it("rolls up kind='decision' rows in /api/usage across totals, models, kinds (By Source), projects, and sessions (#1857)", async () => {
    const dbPath = path.join(tmpRoot, "usage-decision.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE indexed_files (
          path TEXT PRIMARY KEY,
          project_key TEXT NOT NULL,
          project_name TEXT NOT NULL,
          session_id TEXT NOT NULL,
          session_cwd TEXT,
          session_name TEXT,
          first_ts TEXT,
          last_ts TEXT,
          source_kind TEXT NOT NULL DEFAULT 'host',
          is_peer INTEGER NOT NULL DEFAULT 0,
          parent_session_id TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE usage_buckets (
          file_path TEXT NOT NULL,
          day TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'assistant',
          turns INTEGER NOT NULL,
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          cache_read_tokens INTEGER NOT NULL,
          cache_write_tokens INTEGER NOT NULL,
          reasoning_tokens INTEGER NOT NULL,
          total_tokens INTEGER NOT NULL,
          cost_usd REAL NOT NULL,
          PRIMARY KEY (file_path, day, provider, model, kind)
        );
      `);
      db.prepare(
        `INSERT INTO indexed_files (path, project_key, project_name, session_id, session_cwd, session_name, first_ts, last_ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "/sessions/dm.jsonl",
        "/repo/demo",
        "demo",
        "sess-dm-usage",
        "/repo/demo",
        "DM Session",
        "2026-12-17T10:00:00Z",
        "2026-12-17T10:10:00Z",
      );
      db.prepare(
        `INSERT INTO usage_buckets (file_path, day, provider, model, kind, turns, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("/sessions/dm.jsonl", "2026-12-17", "anthropic", "claude-sonnet-4-5", "assistant", 2, 2000, 500, 0, 0, 0, 2500, 0.5);
      db.prepare(
        `INSERT INTO usage_buckets (file_path, day, provider, model, kind, turns, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("/sessions/dm.jsonl", "2026-12-17", "google", "gemini-decision-2", "decision", 4, 10000, 0, 0, 0, 0, 10000, 0.001);
    } finally {
      db.close();
    }

    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        usageDbPath: dbPath,
        fetchUsage: async (query) =>
          collectUsage({ usageDbPath: dbPath } as PidashApiDeps, query.period ?? null, query.from, query.to, {
            activeDaysProject: query.activeDaysProject,
            activeDaysSession: query.activeDaysSession,
          }),
      }),
    );
    const res = await invokeRouter(router, { urlPath: "/api/usage?period=all" });
    assert.equal(res.response.statusCode, 200);
    const data = res.response.json();

    assert.equal(data.totals.cost_usd, 0.501);
    assert.equal(data.totals.turns, 6);
    assert.equal(data.totals.input_tokens, 12000);

    const decisionKind = data.kinds.find((k: any) => k.kind === "decision");
    assert.ok(decisionKind, "expected 'decision' in /api/usage kinds (By Source)");
    assert.equal(decisionKind.turns, 4);
    assert.equal(decisionKind.input_tokens, 10000);
    assert.equal(decisionKind.output_tokens, 0);
    assert.equal(decisionKind.cost_usd, 0.001);

    const decisionModel = data.models.find((m: any) => m.provider === "google" && m.model === "gemini-decision-2");
    assert.ok(decisionModel, "expected google/gemini-decision-2 in /api/usage models");
    assert.equal(decisionModel.cost_usd, 0.001);

    const proj = data.projects[0];
    assert.equal(proj.cost_usd, 0.501);
    assert.ok(proj.kinds.some((k: any) => k.kind === "decision" && k.cost_usd === 0.001));
    const sess = proj.sessions[0];
    assert.equal(sess.cost_usd, 0.501);
    assert.ok(sess.kinds.some((k: any) => k.kind === "decision" && k.cost_usd === 0.001));
  });

  it("deduplicates persist:<id> live crons against unprefixed disk crons on /api/crons", async () => {
    const projDir = path.join(tmpRoot, "proj-crons-dedup");
    fs.mkdirSync(path.join(projDir, ".pi", "cron"), { recursive: true });
    const rawId = "5fdec96b-1111-2222-3333-444455556666";
    fs.writeFileSync(
      path.join(projDir, ".pi", "cron", "crons.json"),
      JSON.stringify({
        version: 1,
        tasks: [
          { id: rawId, scope: "project", cwd: projDir, description: "Watch CI", task: "SECRET", intervalMs: 300_000, createdAt: Date.now(), paused: false },
        ],
      }),
    );

    const router = createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        getLiveCrons: () => [
          {
            sessionId: "sess-cron-1",
            cwd: projDir,
            count: 1,
            updatedAt: new Date().toISOString(),
            tasks: [
              { id: `persist:${rawId}`, description: "Watch CI", schedule: "every 5m", paused: false, scope: "project" },
            ],
          },
        ],
      }),
    );

    const res = await invokeRouter(router, { urlPath: `/api/crons?cwd=${encodeURIComponent(projDir)}` });
    assert.equal(res.response.statusCode, 200);
    const body = res.response.json();
    assert.equal(body.count, 1);
    assert.deepEqual(
      body.crons.map((c: any) => c.id),
      [`persist:${rawId}`],
    );
  });

  it("parses require-before-work frontmatter values strictly in isSkillRequireBeforeWork (#2058)", () => {
    const cases: ReadonlyArray<[string, string, boolean]> = [
      ["lowercase true", "---\nrequire-before-work: true\n---\n", true],
      ["UTF-8 BOM with CRLF uppercase + comment", "\uFEFF---\r\nrequire-before-work: TRUE  # enforce\r\n---\r\nbody", true],
      ["double-quoted Titlecase + comment", '---\nrequire-before-work: "True" # quoted\n---\n', true],
      ["single-quoted true", "---\nrequire-before-work: 'true'\n---\n", true],
      ["explicit false", "---\nrequire-before-work: false\n---\n", false],
      ["commented out line", "---\n# require-before-work: true\n---\n", false],
      ["indented key", "---\n  require-before-work: true\n---\n", false],
      ["trailing text after quote", '---\nrequire-before-work: "true" extra\n---\n', false],
      ["hash without whitespace", "---\nrequire-before-work: true#notcomment\n---\n", false],
      ["body match after frontmatter", "---\nname: docs-guide\n---\nrequire-before-work: true\n", false],
      ["duplicate key last false", "---\nrequire-before-work: true\nrequire-before-work: false\n---\n", false],
      ["duplicate key last true", "---\nrequire-before-work: false\nrequire-before-work: true\n---\n", true],
    ];

    for (const [label, content, expected] of cases) {
      assert.equal(isSkillRequireBeforeWork(content), expected, `case: ${label}`);
    }
  });

  it("exposes requireBeforeWork boolean on each /api/skills loaded entry (#2058)", async () => {
    const repoDir = path.join(tmpRoot, "proj-skills-rbw-entries");
    const fixtures: ReadonlyArray<[string, string, boolean]> = [
      ["team-workflow", "---\nname: team-workflow\nskill-maintenance: auto\nrequire-before-work: true\n---\nBody\n", true],
      ["release-checklist", '---\nname: release-checklist\nrequire-before-work: "True" # enforce\n---\nBody\n', true],
      ["lint-guide", "---\nname: lint-guide\nrequire-before-work: false\n---\nBody\n", false],
      ["deploy-guide", "---\nname: deploy-guide\n# require-before-work: true\n---\nBody\n", false],
      ["docs-guide", "---\nname: docs-guide\n---\nrequire-before-work: true\n", false],
    ];

    for (const [name, content] of fixtures) {
      fs.mkdirSync(path.join(repoDir, ".pi", "skills", name), { recursive: true });
      fs.writeFileSync(path.join(repoDir, ".pi", "skills", name, "SKILL.md"), content);
    }

    const router = createPidashApiRouter(makeBaseDeps(tmpRoot));
    const skills = (await invokeRouter(router, { urlPath: `/api/skills?cwd=${encodeURIComponent(repoDir)}` })).response.json();

    for (const [name, , expected] of fixtures) {
      const entry = skills.loaded.find((s: any) => s.name === name);
      assert.ok(entry, `expected ${name} in loaded skills`);
      assert.equal(entry.requireBeforeWork, expected, `requireBeforeWork mismatch for ${name}`);
    }
  });

  it("reports requireBeforeWorkCount with matching requireBeforeWork array on /api/skills (#2058)", async () => {
    const repoDir = path.join(tmpRoot, "proj-skills-rbw-summary");
    fs.mkdirSync(path.join(repoDir, ".pi", "skills", "team-workflow"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".pi", "skills", "release-checklist"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".pi", "skills", "lint-guide"), { recursive: true });

    fs.writeFileSync(
      path.join(repoDir, ".pi", "skills", "team-workflow", "SKILL.md"),
      "---\nname: team-workflow\nrequire-before-work: true # required\n---\n",
    );
    fs.writeFileSync(
      path.join(repoDir, ".pi", "skills", "release-checklist", "SKILL.md"),
      "---\nname: release-checklist\nrequire-before-work: 'true'\n---\n",
    );
    fs.writeFileSync(
      path.join(repoDir, ".pi", "skills", "lint-guide", "SKILL.md"),
      "---\nname: lint-guide\nrequire-before-work: false\n---\n",
    );

    const router = createPidashApiRouter(makeBaseDeps(tmpRoot));
    const skills = (await invokeRouter(router, { urlPath: `/api/skills?cwd=${encodeURIComponent(repoDir)}` })).response.json();

    assert.equal(skills.requireBeforeWorkCount, 2);
    assert.deepEqual(skills.requireBeforeWork, ["release-checklist", "team-workflow"]);
  });

  it("detects requireBeforeWork on /api/skills when frontmatter exceeds 8,192 bytes (#2058)", async () => {
    const repoDir = path.join(tmpRoot, "proj-skills-large-fm-rbw");
    fs.mkdirSync(path.join(repoDir, ".pi", "skills", "long-meta-skill"), { recursive: true });
    const padding = `# ${"x".repeat(100)}\n`.repeat(95); // > 9.5 KiB before closing delimiter
    const content = `---\nname: long-meta-skill\n${padding}require-before-work: true\n---\n\n# Body\n`;
    assert.ok(Buffer.byteLength(content, "utf8") > 8_192, "fixture frontmatter should exceed 8 KiB");
    fs.writeFileSync(path.join(repoDir, ".pi", "skills", "long-meta-skill", "SKILL.md"), content);

    const router = createPidashApiRouter(makeBaseDeps(tmpRoot));
    const skills = (await invokeRouter(router, { urlPath: `/api/skills?cwd=${encodeURIComponent(repoDir)}` })).response.json();

    const entry = skills.loaded.find((s: any) => s.name === "long-meta-skill");
    assert.ok(entry, "expected long-meta-skill in loaded skills");
    assert.equal(entry.requireBeforeWork, true);
    assert.equal(skills.requireBeforeWorkCount, 1);
    assert.deepEqual(skills.requireBeforeWork, ["long-meta-skill"]);
  });

  const makeUsageProxyRouter = (
    directDb: string,
    onQuery?: (query: any) => void,
  ): ReturnType<typeof createPidashApiRouter> => {
    const hubPayload = {
      period: "all",
      date_range: { from: null, to: null },
      active_days: [],
      generated_at: new Date(0).toISOString(),
      db_available: true,
      db_stats: { files_indexed: 1, files_updated: 0, sync_ms: 0 },
      totals: { cost_usd: 1, input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 2, cache_hit_pct: 0, turns: 1, sessions: 1, projects: 1 },
      models: [],
      kinds: [],
      projects: [
        {
          project_key: "/home/secret/remote-proj",
          project_name: "remote-proj",
          cost_usd: 1,
          total_tokens: 2,
          input_tokens: 1,
          output_tokens: 1,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cache_hit_pct: 0,
          turns: 1,
          sessions_count: 1,
          last_ts: "2026-05-01T00:00:00Z",
          models: [],
          kinds: [],
          sessions: [
            {
              session_key: "s1#abc",
              session_id: "s1",
              session_name: "Remote",
              session_cwd: "/home/secret/remote-proj",
              first_ts: "2026-05-01T00:00:00Z",
              last_ts: "2026-05-01T00:00:00Z",
              is_peer: true,
              parent_session_id: "",
              machine: "mediaserver",
              remote: true,
              turns: 1,
              cost_usd: 1,
              total_tokens: 2,
              input_tokens: 1,
              output_tokens: 1,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              reasoning_tokens: 0,
              cache_hit_pct: 0,
              models: [],
              kinds: [],
            },
          ],
        },
      ],
    };
    return createPidashApiRouter(
      makeBaseDeps(tmpRoot, {
        getBind: () => "0.0.0.0",
        usageDbPath: directDb,
        fetchUsage: async (query) => {
          onQuery?.(query);
          return { ok: true, data: hubPayload };
        },
      }),
    );
  };

  it("proxies /api/usage to pi-ws-server", async () => {
    const directDb = path.join(tmpRoot, "must-not-read-directly.db");
    let captured: any = null;
    const router = makeUsageProxyRouter(directDb, (query) => {
      captured = query;
    });
    const local = await invokeRouter(router, { urlPath: "/api/usage?period=7d&session_id=s1" });
    assert.equal(local.response.statusCode, 200);
    assert.equal(local.response.json().projects[0].project_key, "/home/secret/remote-proj");
    assert.equal(captured.period, "7d");
    assert.equal(captured.sessionId, "s1");
    assert.equal(fs.existsSync(directDb), false, "PiDash must not open usage.db directly");
  });

  it("redacts host paths in /api/usage for non-loopback callers", async () => {
    const directDb = path.join(tmpRoot, "must-not-read-directly-remote.db");
    const router = makeUsageProxyRouter(directDb);
    const remote = await invokeRouter(router, {
      urlPath: "/api/usage?period=all",
      remoteAddress: "192.168.1.44",
      host: "192.168.1.10:19190",
    });
    assert.equal(remote.response.statusCode, 200);
    const body = remote.response.json();
    assert.equal(body.projects[0].project_key, redactUsageProjectKeyForRemote("/home/secret/remote-proj"));
    assert.equal(body.projects[0].sessions[0].session_cwd, "remote-proj");
    assert.equal(body.projects[0].sessions[0].machine, "mediaserver");
    assert.equal(body.projects[0].sessions[0].remote, true);
    assert.equal(remote.response.bodyText.includes("/home/secret"), false);
  });

  it("detects adopted on /api/skills when frontmatter exceeds 8,192 bytes (#2058)", async () => {
    const repoDir = path.join(tmpRoot, "proj-skills-large-fm-adopted");
    fs.mkdirSync(path.join(repoDir, ".pi", "skills", "long-meta-skill"), { recursive: true });
    const padding = `# ${"x".repeat(100)}\n`.repeat(95); // > 9.5 KiB before closing delimiter
    const content = `---\nname: long-meta-skill\n${padding}skill-maintenance: auto\n---\n\n# Body\n`;
    assert.ok(Buffer.byteLength(content, "utf8") > 8_192, "fixture frontmatter should exceed 8 KiB");
    fs.writeFileSync(path.join(repoDir, ".pi", "skills", "long-meta-skill", "SKILL.md"), content);

    const router = createPidashApiRouter(makeBaseDeps(tmpRoot));
    const skills = (await invokeRouter(router, { urlPath: `/api/skills?cwd=${encodeURIComponent(repoDir)}` })).response.json();

    const entry = skills.loaded.find((s: any) => s.name === "long-meta-skill");
    assert.ok(entry, "expected long-meta-skill in loaded skills");
    assert.equal(entry.adopted, true);
  });
});
