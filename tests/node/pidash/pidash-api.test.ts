import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import defaultFs from "node:fs";
import * as http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { collectSkills, createPidashApiRouter, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
import { redactUsageProjectKeyForRemote } from "../../../scripts/ws-hub/usage-redaction.ts";
import { createDaemonServer } from "../../../scripts/daemon-shared.ts";
import { createAsyncAgentRegistry, registerPidashSession, type PiClient } from "../../../scripts/pidash-session-state.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { stubFileSystem } from "../helpers/stub-file-system.js";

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

  for (const [name, request] of [
    ["a LAN address", { urlPath: "/api/version", remoteAddress: "192.168.1.50" }],
    ["an unknown address", { urlPath: "/api/status", remoteAddress: undefined }],
    ["a LAN address on the build status", { urlPath: "/api/podman-build-status", remoteAddress: "10.0.0.8" }],
    ["a LAN preflight", { urlPath: "/api/peers", method: "OPTIONS", remoteAddress: "192.168.1.50" }],
    ["a foreign Origin", { urlPath: "/api/version", origin: "http://192.168.1.42:8080" }],
    ["a rebound Host", { urlPath: "/api/status", host: "rebind.attacker.example:19190" }],
  ] as const) {
    it(`refuses ${name}`, async () => {
      const router = createPidashApiRouter(makeBaseDeps(tmpRoot));
      assert.equal((await invokeRouter(router, request)).response.statusCode, 403);
    });
  }

  it("supports non-loopback pi_ws_bind with strict Host/Origin matching and 405 on OPTIONS/POST", async () => {
    const router = createPidashApiRouter(makeBaseDeps(tmpRoot, { getBind: () => "0.0.0.0" }));
    const ok = await invokeRouter(router, {
      urlPath: "/api/version",
      remoteAddress: "10.20.30.50",
      host: "10.20.30.198:19190",
      origin: "http://10.20.30.198:19190",
    });
    assert.equal(ok.response.statusCode, 200);
    assert.equal(ok.response.headers["access-control-allow-origin"], "http://10.20.30.198:19190");

    for (const bad of [
      { host: "rebind.evil.com:19190" },
      { host: "10.20.30.198:19190", origin: "https://evil.example" },
      { host: "10.20.30.198:19190", origin: "http://10.20.30.198:9999" },
      { host: "10.20.30.198:19190", origin: "http://10.20.30.198:19190/extra" },
      { host: "10.20.30.198:19190", origin: "http://localhost:3000" },
      { host: "127.0.0.1:19190", origin: "http://localhost:3000" },
    ]) {
      assert.equal(
        (await invokeRouter(router, { urlPath: "/api/version", remoteAddress: "10.20.30.50", ...bad })).response.statusCode,
        403,
      );
    }

    assert.equal(
      (await invokeRouter(router, {
        urlPath: "/api/version",
        method: "POST",
        remoteAddress: "10.20.30.50",
        host: "10.20.30.198:19190",
        origin: "http://10.20.30.198:19190",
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

  it("rejects invalid session path separators on /api/tasks with 400", async () => {
    const router = createPidashApiRouter(makeBaseDeps(tmpRoot, { getLiveTasks: () => [] }));
    assert.equal((await invokeRouter(router, { urlPath: "/api/tasks?session=../escape" })).response.statusCode, 400);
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

      const git = (await invokeRouter(router, { urlPath: `/api/settings?cwd=${encodeURIComponent(projDir)}&category=${encodeURIComponent("Git & Review")}` })).response.json();
      assert.equal(git.settings.find((s: any) => s.key === "dco")?.source, "E");
      const enf = (await invokeRouter(router, { urlPath: `/api/settings?cwd=${encodeURIComponent(projDir)}&category=Agents` })).response.json();
      assert.deepEqual(enf.settings.find((s: any) => s.key === "enforce_agent_routing")?.enum, ["off", "overrides", "all"]);
      const ui = (await invokeRouter(router, { urlPath: `/api/settings?cwd=${encodeURIComponent(projDir)}&category=${encodeURIComponent("Interface & Notifications")}` })).response.json();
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

    // /api/memory also surfaces decision-model memory telemetry
    const memRes = await invokeRouter(router, {
      urlPath: `/api/memory?cwd=${encodeURIComponent(repoDir)}`,
    });
    assert.equal(memRes.response.statusCode, 200);
    const memBody = memRes.response.json();
    assert.equal(memBody.decisionModel.telemetry.skippedTrivialDreams, 3);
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
              machine: "build-host",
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
    assert.equal(body.projects[0].sessions[0].machine, "build-host");
    assert.equal(body.projects[0].sessions[0].remote, true);
    assert.equal(remote.response.bodyText.includes("/home/secret"), false);
  });
});

describe("outdated skills on /api/skills (#2386)", () => {
  it("lists adopted skills without the current skill-builder version, also from .agents/skills", (t) => {
    const adopted = (version: number) => `---\nname: demo\nskill-maintenance: auto\nskill-builder: ${version}\n---\n`;
    const files: Record<string, string> = {
      "/pkg/skills/skill-builder/SKILL.md": "---\nname: skill-builder\nbuilder-version: 2\n---\n",
      "/virtual/repo/.pi/skills/old/SKILL.md": adopted(1),
      "/virtual/repo/.pi/skills/new/SKILL.md": adopted(2),
      "/virtual/repo/.pi/skills/plain/SKILL.md": "---\nname: plain\n---\n",
      "/virtual/repo/.agents/skills/shared/SKILL.md": adopted(1),
    };
    stubFileSystem(t, {}, files);
    const open = Object.keys(files);
    t.mock.method(defaultFs, "readdirSync", (dir: unknown) => {
      const names = new Set(open.filter((file) => file.startsWith(`${dir}/`)).map((file) => file.slice(String(dir).length + 1).split("/")[0]!));
      return [...names].map((name) => ({ name, isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false }));
    });
    t.mock.method(defaultFs, "openSync", (file: unknown) => {
      if (!(String(file) in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return open.indexOf(String(file));
    });
    t.mock.method(defaultFs, "readSync", (fd: number, buffer: Buffer, offset: number, length: number, position: number) =>
      Buffer.from(files[open[fd]!]!).copy(buffer, offset, position, position + length));
    t.mock.method(defaultFs, "closeSync", () => {});
    syncBuiltinESMExports();
    const result = collectSkills({ homeDir: "/virtual/home", packageRoot: "/pkg" } as any, "/virtual/repo");
    assert.equal(result.builderVersion, 2);
    assert.deepEqual(result.outdated, ["old", "shared"]);
    assert.equal(result.outdatedCount, 2);
  });
});
