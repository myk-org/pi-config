/**
 * Unit tests for desktop notification title formatting and terminalNotify gating (#1464).
 *
 * Run with: npx tsx --test --test-concurrency=4 tests/node/orchestrator/terminal-notify.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  formatNotificationTitle,
  setTerminalNotifyExecForTests,
  terminalNotify,
} from "../../../extensions/orchestrator/utils.js";
import { registerAskUser } from "../../../extensions/orchestrator/ask-user.js";
import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import { registerStatusLine } from "../../../extensions/orchestrator/status-line.js";
import {
  clearSettingsCache,
  detectSource,
  getSetting,
  setGlobalSettingsPath,
  SETTINGS_KEYS,
} from "../../../extensions/orchestrator/project-settings.js";
import { testMutateSetting as updateSetting } from "../helpers/settings-auth.js";
import { CATEGORIES } from "../../../extensions/orchestrator/settings-tui-helpers.js";
import {
  getPiLogPath,
  setGlobalSessionId,
  setLogLevelPin,
} from "../../../extensions/shared/file-logger.js";
import { registerComs } from "../../../extensions/coms/coms-wrapper.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

useTestComsHub();
import { resetSessionBridge, setComsActive } from "../../../extensions/shared/session-bridge.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const GIT_ENV = isolatedGitEnv({
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
});

function git(args: string[], cwd: string): void {
  execFileSync("git", args, { cwd, env: GIT_ENV, stdio: ["ignore", "pipe", "ignore"] });
}

function makeRealRepo(base: string, name: string): string {
  const repo = join(base, name);
  mkdirSync(repo, { recursive: true });
  git(["init", "-q"], repo);
  writeFileSync(join(repo, "README.md"), "hi\n", "utf-8");
  git(["add", "README.md"], repo);
  git(["commit", "-q", "-m", "init"], repo);
  return repo;
}

function makeComsTestPi() {
  const tools = new Map<string, any>();
  const events = new Map<string, any[]>();
  let activeTools: string[] = [];
  const pi = {
    events: {
      emit: () => {},
      on: () => () => {},
    },
    registerCommand: () => {},
    registerShortcut: () => {},
    registerTool: (tool: any) => {
      tools.set(tool.name, tool);
      if (tool.defaultActive !== false && !activeTools.includes(tool.name)) {
        activeTools.push(tool.name);
      }
    },
    registerFlag: () => {},
    registerMessageRenderer: () => {},
    getFlag: () => undefined,
    getAllTools: () => [...tools.values()],
    getActiveTools: () => [...activeTools],
    setActiveTools: (names: string[]) => {
      activeTools = [...names];
    },
    on: (event: string, handler: any) => {
      const list = events.get(event) ?? [];
      list.push(handler);
      events.set(event, list);
    },
    appendEntry: () => {},
    sendMessage: () => {},
  };
  return { pi, tools, events };
}

describe("formatNotificationTitle", () => {
  let base: string;

  beforeEach(() => {
    resetSessionBridge({ all: true });
    base = makeTempDir("terminal-notify-");
  });

  afterEach(() => {
    resetSessionBridge({ all: true });
  });

  it("formats main git checkout with repo name", () => {
    const repo = makeRealRepo(base, "my-repo");
    const title = formatNotificationTitle("pi", { cwd: repo, argv: ["node", "pi"] });
    assert.equal(title, "pi (my-repo)");
  });

  it("formats subdirectory of main git checkout with repo name", () => {
    const repo = makeRealRepo(base, "my-repo");
    const nested = join(repo, "packages", "sub");
    mkdirSync(nested, { recursive: true });
    const title = formatNotificationTitle("pi", { cwd: nested, argv: ["node", "pi"] });
    assert.equal(title, "pi (my-repo)");
  });

  it("formats real linked git worktree with repo plus worktree name", () => {
    const repo = makeRealRepo(base, "pi-config");
    const worktree = join(base, "issue-1449-turn-snapshots");
    git(["worktree", "add", "-q", worktree, "-b", "wt-branch"], repo);
    const title = formatNotificationTitle("pi", { cwd: worktree, argv: ["node", "pi"] });
    assert.equal(title, "pi (pi-config · issue-1449-turn-snapshots)");
  });

  it("formats linked worktree gitdir fixture with repo plus worktree name", () => {
    const worktree = join(base, "issue-1464-wt");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(
      join(worktree, ".git"),
      `gitdir: ${join(base, "pi-config", ".git", "worktrees", "issue-1464-wt")}\n`,
      "utf-8",
    );
    const title = formatNotificationTitle("pi", { cwd: worktree, argv: ["node", "pi"] });
    assert.equal(title, "pi (pi-config · issue-1464-wt)");
  });

  it("formats COMS peer from separate --cname flag", () => {
    const repo = makeRealRepo(base, "pi-config");
    const title = formatNotificationTitle("pi", {
      cwd: repo,
      argv: ["node", "pi", "--coms", "--cname", "peer-1449-snapshots"],
    });
    assert.equal(title, "pi (pi-config · peer-1449-snapshots)");
  });

  it("formats COMS peer from equals --cname flag", () => {
    const repo = makeRealRepo(base, "pi-config");
    const title = formatNotificationTitle("pi", {
      cwd: repo,
      argv: ["node", "pi", "--coms", "--cname=peer-foo"],
    });
    assert.equal(title, "pi (pi-config · peer-foo)");
  });

  it("prefers COMS peer name over linked worktree name", () => {
    const worktree = join(base, "issue-1449-turn-snapshots");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(
      join(worktree, ".git"),
      `gitdir: ${join(base, "pi-config", ".git", "worktrees", "issue-1449-turn-snapshots")}\n`,
      "utf-8",
    );
    const title = formatNotificationTitle("pi", {
      cwd: worktree,
      argv: ["node", "pi", "--coms", "--cname", "peer-1449-snapshots"],
    });
    assert.equal(title, "pi (pi-config · peer-1449-snapshots)");
  });

  it("avoids duplicate label when peer name matches repo name", () => {
    const repo = makeRealRepo(base, "pi-config");
    const title = formatNotificationTitle("pi", {
      cwd: repo,
      argv: ["node", "pi", "--coms", "--cname", "pi-config"],
    });
    assert.equal(title, "pi (pi-config)");
  });

  it("falls back to directory basename outside git repos", () => {
    const plain = join(base, "scratch-folder");
    mkdirSync(plain, { recursive: true });
    const title = formatNotificationTitle("pi", { cwd: plain, argv: ["node", "pi"] });
    assert.equal(title, "pi (scratch-folder)");
  });

  it("honors custom resolveGitCommonDir option", () => {
    const title = formatNotificationTitle("pi", {
      cwd: "/virtual/pi-config/.worktrees/feature-x",
      argv: ["node", "pi"],
      resolveGitCommonDir: () => "/virtual/pi-config/.git",
    });
    assert.equal(title, "pi (pi-config · feature-x)");
  });

  it("derives repo name from separate git directory without worktree suffix", () => {
    const separateGitDir = join(base, "project.git");
    const workingCopy = join(base, "working-copy");
    mkdirSync(workingCopy, { recursive: true });
    git(["init", "-q", `--separate-git-dir=${separateGitDir}`], workingCopy);
    const title = formatNotificationTitle("pi", { cwd: workingCopy, argv: ["node", "pi"] });
    assert.equal(title, "pi (project)");
  });

  it("reflects git classification change on subsequent notification for same directory", () => {
    const dir = join(base, "evolving-dir");
    mkdirSync(dir, { recursive: true });
    assert.equal(formatNotificationTitle("pi", { cwd: dir, argv: ["node", "pi"] }), "pi (evolving-dir)");

    writeFileSync(
      join(dir, ".git"),
      `gitdir: ${join(base, "pi-config", ".git", "worktrees", "evolving-dir")}\n`,
      "utf-8",
    );
    assert.equal(formatNotificationTitle("pi", { cwd: dir, argv: ["node", "pi"] }), "pi (pi-config · evolving-dir)");
  });

  it("includes active in-session COMS peer name from session bridge", () => {
    const repo = makeRealRepo(base, "my-repo");
    setComsActive(true, "sess-active", "peer-live");
    const title = formatNotificationTitle("pi", {
      cwd: repo,
      argv: ["node", "pi"],
      sessionKey: "sess-active",
    });
    assert.equal(title, "pi (my-repo · peer-live)");
  });

  it("isolates active COMS peer name across sessions", () => {
    const repo = makeRealRepo(base, "my-repo");
    setComsActive(true, "sess-a", "peer-alpha");
    const title = formatNotificationTitle("pi", {
      cwd: repo,
      argv: ["node", "pi"],
      sessionKey: "sess-b",
    });
    assert.equal(title, "pi (my-repo)");
  });

  it("falls back to linked worktree name after COMS deactivation", () => {
    const worktree = join(base, "issue-1464-wt");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(
      join(worktree, ".git"),
      `gitdir: ${join(base, "pi-config", ".git", "worktrees", "issue-1464-wt")}\n`,
      "utf-8",
    );
    setComsActive(true, "sess-stop", "peer-live");
    setComsActive(false, "sess-stop");
    const title = formatNotificationTitle("pi", {
      cwd: worktree,
      argv: ["node", "pi"],
      sessionKey: "sess-stop",
    });
    assert.equal(title, "pi (pi-config · issue-1464-wt)");
  });

  it("uses peer name activated via coms_start tool in an existing session", async () => {
    const repo = makeRealRepo(base, "pi-config");
    const comsDir = join(base, "coms");
    const sessionKey = "sess-coms-start-1464";
    const { pi, tools } = makeComsTestPi();
    const registered = registerComs(pi as any, {
      comsDir,
      sessionId: sessionKey,
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });
    const ctx = {
      cwd: repo,
      hasUI: false,
      ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
      sessionManager: {
        getSessionId: () => sessionKey,
        getEntries: () => [],
      },
    };
    try {
      const startTool = tools.get("coms_start");
      assert.ok(startTool);
      const res = await startTool.execute("call-1", { cname: "peer-session-live" }, undefined, undefined, ctx);
      assert.equal(res.details?.ok, true);

      const title = formatNotificationTitle("pi", {
        cwd: repo,
        argv: ["node", "pi"],
        sessionKey,
      });
      assert.equal(title, "pi (pi-config · peer-session-live)");
    } finally {
      await registered.runtime.stop();
    }
  });

  it("clears peer name after coms_stop tool deactivates session", async () => {
    const repo = makeRealRepo(base, "pi-config");
    const comsDir = join(base, "coms");
    const sessionKey = "sess-coms-stop-1464";
    const { pi, tools } = makeComsTestPi();
    const registered = registerComs(pi as any, {
      comsDir,
      sessionId: sessionKey,
      allowSubagentChild: true,
      registerSignalHandlers: false,
    });
    const ctx = {
      cwd: repo,
      hasUI: false,
      ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
      sessionManager: {
        getSessionId: () => sessionKey,
        getEntries: () => [],
      },
    };
    try {
      const startTool = tools.get("coms_start");
      const stopTool = tools.get("coms_stop");
      assert.ok(startTool);
      assert.ok(stopTool);
      const started = await startTool.execute("call-1", { cname: "peer-session-temp" }, undefined, undefined, ctx);
      assert.equal(started.details?.ok, true);
      await stopTool.execute("call-2", {}, undefined, undefined, ctx);

      const title = formatNotificationTitle("pi", {
        cwd: repo,
        argv: ["node", "pi"],
        sessionKey,
      });
      assert.equal(title, "pi (pi-config)");
    } finally {
      await registered.runtime.stop();
    }
  });
});

describe("terminalNotify", () => {
  let savedSubagentChild: string | undefined;
  let savedSupervisedPeer: string | undefined;
  let savedDesktopNotificationsEnv: string | undefined;
  let globalSettingsPath: string;

  beforeEach(() => {
    resetSessionBridge({ all: true });
    savedSubagentChild = process.env.PI_SUBAGENT_CHILD;
    savedSupervisedPeer = process.env.PI_COMS_SUPERVISED_PEER;
    savedDesktopNotificationsEnv = process.env.PI_DESKTOP_NOTIFICATIONS;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_DESKTOP_NOTIFICATIONS;
    const globalDir = makeTempDir("terminal-notify-global-");
    globalSettingsPath = join(globalDir, "pi-config-settings.json");
    setGlobalSettingsPath(globalSettingsPath);
    clearSettingsCache();
  });

  afterEach(() => {
    setTerminalNotifyExecForTests(null);
    resetSessionBridge({ all: true });
    setGlobalSettingsPath(null);
    clearSettingsCache();
    if (savedSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = savedSubagentChild;
    if (savedSupervisedPeer === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
    else process.env.PI_COMS_SUPERVISED_PEER = savedSupervisedPeer;
    if (savedDesktopNotificationsEnv === undefined) delete process.env.PI_DESKTOP_NOTIFICATIONS;
    else process.env.PI_DESKTOP_NOTIFICATIONS = savedDesktopNotificationsEnv;
  });

  it("declares desktop_notifications schema in UI group with default true", () => {
    const def = SETTINGS_KEYS.desktop_notifications;
    assert.ok(def, "desktop_notifications must exist in settings-keys.json");
    assert.equal(def.type, "bool");
    assert.equal(def.default, true);
    assert.equal(def.env, "PI_DESKTOP_NOTIFICATIONS");
    assert.equal(def.group, "UI");
    assert.notEqual(def.global_only, true);
    const uiCategory = CATEGORIES.find((c) => c.label === "UI");
    assert.ok(uiCategory?.keys.includes("desktop_notifications"));
  });

  it("suppresses notification for subagent children", () => {
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));
    process.env.PI_SUBAGENT_CHILD = "1";

    terminalNotify("pi", "Action required");

    assert.equal(calls.length, 0);
  });

  it("sends notification for supervised COMS peers when enabled by default", () => {
    const base = makeTempDir("terminal-notify-peer-");
    const repo = makeRealRepo(base, "my-repo");
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));
    process.env.PI_COMS_SUPERVISED_PEER = "1";

    terminalNotify("pi", "Action required", { cwd: repo, argv: ["node", "pi"] });

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ["pi (my-repo)", "Action required"]);
  });

  it("forwards sessionKey to include active in-session COMS peer name", () => {
    const base = makeTempDir("terminal-notify-session-");
    const repo = makeRealRepo(base, "my-repo");
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));
    setComsActive(true, "sess-notify", "peer-inline");

    terminalNotify("pi", "Task completed", { cwd: repo, argv: ["node", "pi"], sessionKey: "sess-notify" });

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ["pi (my-repo · peer-inline)", "Task completed"]);
  });

  it("sends notification by default when desktop_notifications is unset", () => {
    const base = makeTempDir("terminal-notify-default-on-");
    const repo = makeRealRepo(base, "my-repo");
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));

    assert.equal(getSetting(repo, "desktop_notifications"), true);
    assert.equal(detectSource("desktop_notifications", SETTINGS_KEYS.desktop_notifications, repo), "D");
    terminalNotify("pi", "Default on", { cwd: repo, argv: ["node", "pi"] });
    assert.equal(calls.length, 1);
  });

  it("suppresses notification when desktop_notifications is false globally", () => {
    const base = makeTempDir("terminal-notify-global-off-");
    const repo = makeRealRepo(base, "my-repo");
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));

    writeFileSync(globalSettingsPath, JSON.stringify({ desktop_notifications: false }), "utf-8");
    clearSettingsCache();

    assert.equal(getSetting(repo, "desktop_notifications"), false);
    assert.equal(detectSource("desktop_notifications", SETTINGS_KEYS.desktop_notifications, repo), "G");
    terminalNotify("pi", "Global off", { cwd: repo, argv: ["node", "pi"] });
    assert.equal(calls.length, 0);
  });

  it("suppresses notification immediately when another process writes a mute to disk", () => {
    const base = makeTempDir("terminal-notify-cross-proc-");
    const repo = makeRealRepo(base, "my-repo");
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));

    // Warm the settings layer cache with an initial notification.
    terminalNotify("pi", "Before external mute", { cwd: repo, argv: ["node", "pi"] });
    assert.equal(calls.length, 1);

    // Simulate another Pi process saving a global mute without clearing this process's cache.
    writeFileSync(globalSettingsPath, JSON.stringify({ desktop_notifications: false }), "utf-8");

    terminalNotify("pi", "After external mute", { cwd: repo, argv: ["node", "pi"] });
    assert.equal(calls.length, 1);
  });

  it("logs desktop_notification_suppressed debug event when muted", () => {
    const base = makeTempDir("terminal-notify-log-");
    const repo = makeRealRepo(base, "muted-log-repo");
    const fakeHome = makeTempDir("terminal-notify-log-home-");
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));
    writeFileSync(globalSettingsPath, JSON.stringify({ desktop_notifications: false }), "utf-8");
    clearSettingsCache();

    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevSid = (globalThis as any).__piConfigSessionId;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    setGlobalSessionId(`terminal-notify-log-${Date.now()}`);
    setLogLevelPin("utils", "debug");
    try {
      terminalNotify("pi", "Muted alert", { cwd: repo, argv: ["node", "pi"] });
      assert.equal(calls.length, 0);

      const logPath = getPiLogPath("utils");
      assert.ok(logPath, "expected utils log path");
      const content = readFileSync(logPath, "utf-8");
      assert.match(content, /desktop_notification_suppressed/);
      assert.ok(content.includes(`"title":"pi"`), `expected title in log: ${content}`);
      assert.ok(content.includes(repo), `expected cwd ${repo} in log: ${content}`);
    } finally {
      setLogLevelPin("utils", null);
      (globalThis as any).__piConfigSessionId = prevSid;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  });

  it("suppresses notification when project overrides global true to false", () => {
    const base = makeTempDir("terminal-notify-project-off-");
    const repoMute = makeRealRepo(base, "noisy-repo");
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));

    mkdirSync(join(repoMute, ".pi"), { recursive: true });
    writeFileSync(join(repoMute, ".pi", "pi-config-settings.json"), JSON.stringify({ desktop_notifications: false }), "utf-8");
    clearSettingsCache();

    assert.equal(getSetting(repoMute, "desktop_notifications"), false);
    assert.equal(detectSource("desktop_notifications", SETTINGS_KEYS.desktop_notifications, repoMute), "P");
    terminalNotify("pi", "Muted project", { cwd: repoMute, argv: ["node", "pi"] });
    assert.equal(calls.length, 0);
  });

  it("enables notification when project overrides global false to true", () => {
    const base = makeTempDir("terminal-notify-project-on-");
    const repoLoud = makeRealRepo(base, "important-repo");
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));

    writeFileSync(globalSettingsPath, JSON.stringify({ desktop_notifications: false }), "utf-8");
    mkdirSync(join(repoLoud, ".pi"), { recursive: true });
    writeFileSync(join(repoLoud, ".pi", "pi-config-settings.json"), JSON.stringify({ desktop_notifications: true }), "utf-8");
    clearSettingsCache();

    assert.equal(getSetting(repoLoud, "desktop_notifications"), true);
    assert.equal(detectSource("desktop_notifications", SETTINGS_KEYS.desktop_notifications, repoLoud), "P");
    terminalNotify("pi", "Enabled project", { cwd: repoLoud, argv: ["node", "pi"] });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ["pi (important-repo)", "Enabled project"]);
  });

  it("inherits main checkout desktop_notifications setting inside a linked git worktree", () => {
    const base = makeTempDir("terminal-notify-wt-");
    const repo = makeRealRepo(base, "main-repo");
    const wt = join(base, "wt-muted");
    git(["worktree", "add", "-q", "-b", "feat/wt-muted", wt], repo);
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(join(repo, ".pi", "pi-config-settings.json"), JSON.stringify({ desktop_notifications: false }), "utf-8");
    clearSettingsCache();

    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));

    terminalNotify("pi", "From worktree", { cwd: wt, argv: ["node", "pi"] });
    assert.equal(calls.length, 0);
  });

  it("suppresses default notifications when PI_DESKTOP_NOTIFICATIONS=0", () => {
    const base = makeTempDir("terminal-notify-env-off-");
    const repo = makeRealRepo(base, "env-repo");
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));

    process.env.PI_DESKTOP_NOTIFICATIONS = "0";
    clearSettingsCache();
    assert.equal(getSetting(repo, "desktop_notifications"), false);
    assert.equal(detectSource("desktop_notifications", SETTINGS_KEYS.desktop_notifications, repo), "E");
    terminalNotify("pi", "Env off", { cwd: repo, argv: ["node", "pi"] });
    assert.equal(calls.length, 0);
  });

  it("enables notifications over global false when PI_DESKTOP_NOTIFICATIONS=1", () => {
    const base = makeTempDir("terminal-notify-env-on-");
    const repo = makeRealRepo(base, "env-repo");
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));

    writeFileSync(globalSettingsPath, JSON.stringify({ desktop_notifications: false }), "utf-8");
    process.env.PI_DESKTOP_NOTIFICATIONS = "1";
    clearSettingsCache();
    assert.equal(getSetting(repo, "desktop_notifications"), true);
    assert.equal(detectSource("desktop_notifications", SETTINGS_KEYS.desktop_notifications, repo), "E");
    terminalNotify("pi", "Env on", { cwd: repo, argv: ["node", "pi"] });
    assert.equal(calls.length, 1);
  });

  it("lets project setting take precedence over PI_DESKTOP_NOTIFICATIONS", () => {
    const base = makeTempDir("terminal-notify-env-proj-");
    const repo = makeRealRepo(base, "env-repo");
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));

    // Intentional alignment with built-in pi-config getSetting() precedence (P > E > G > D)
    // documented in docs/configuration.md#resolution-order; keeps desktop_notifications
    // consistent with all other non-global_only settings rather than special-casing env > project.
    process.env.PI_DESKTOP_NOTIFICATIONS = "1";
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(join(repo, ".pi", "pi-config-settings.json"), JSON.stringify({ desktop_notifications: false }), "utf-8");
    clearSettingsCache();
    assert.equal(getSetting(repo, "desktop_notifications"), false);
    assert.equal(detectSource("desktop_notifications", SETTINGS_KEYS.desktop_notifications, repo), "P");
    terminalNotify("pi", "Project beats env", { cwd: repo, argv: ["node", "pi"] });
    assert.equal(calls.length, 0);
  });

  it("reflects live updateSetting toggles immediately without manual cache clearing", () => {
    const base = makeTempDir("terminal-notify-live-");
    const repo = makeRealRepo(base, "live-repo");
    const calls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => calls.push(args));

    terminalNotify("pi", "Before toggle", { cwd: repo, argv: ["node", "pi"] });
    assert.equal(calls.length, 1);

    const disableRes = updateSetting(repo, "project", "desktop_notifications", false);
    assert.equal(disableRes.ok, true);
    terminalNotify("pi", "After disable", { cwd: repo, argv: ["node", "pi"] });
    assert.equal(calls.length, 1);

    const enableRes = updateSetting(repo, "project", "desktop_notifications", true);
    assert.equal(enableRes.ok, true);
    terminalNotify("pi", "After re-enable", { cwd: repo, argv: ["node", "pi"] });
    assert.equal(calls.length, 2);
  });

  it("forwards ctx.cwd from ask_user to terminalNotify", async () => {
    const base = makeTempDir("terminal-notify-ask-");
    const repo = makeRealRepo(base, "caller-repo");
    const received: Array<{ title: string; body: string; cwd?: string }> = [];

    const { pi, tools } = makeComsTestPi();
    registerAskUser(pi as any, (title, body, cwd) => {
      received.push({ title, body, cwd });
    });

    const askTool = tools.get("ask_user");
    assert.ok(askTool);
    await askTool.execute(
      "call-1",
      { question: "Proceed?", options: ["Yes", "No"] },
      undefined,
      undefined,
      {
        cwd: repo,
        hasUI: true,
        mode: "tui",
        ui: {
          custom: async () => "Yes",
          notify: () => {},
          setStatus: () => {},
          setWidget: () => {},
        },
        sessionManager: { getSessionId: () => "sess-ask" },
      },
    );

    assert.deepEqual(received, [{ title: "pi", body: "Action required", cwd: repo }]);
  });

  it("forwards ctx.cwd from status-line agent_settled to terminalNotify", async () => {
    const base = makeTempDir("terminal-notify-status-");
    const repo = makeRealRepo(base, "caller-repo");
    const received: Array<{ title: string; body: string; cwd?: string }> = [];

    const { pi, events } = makeComsTestPi();
    registerStatusLine(
      pi as any,
      false,
      (title, body, cwd) => {
        received.push({ title, body, cwd });
      },
      {
        runGitAsync: async () => ({ stdout: "", code: 1 }),
        hasLinkedWorktreesHint: () => false,
      },
    );

    const settledHandlers = events.get("agent_settled") ?? [];
    assert.equal(settledHandlers.length, 1);
    await settledHandlers[0]({ aborted: false }, { cwd: repo });

    assert.deepEqual(received, [{ title: "pi", body: "Task completed", cwd: repo }]);

    for (const h of events.get("session_shutdown") ?? []) h({});
  });

  it("forwards job.cwd from async-agents completion ahead of parent session cwd", async () => {
    const base = makeTempDir("terminal-notify-async-");
    const parentRepo = makeRealRepo(base, "parent-repo");
    const workerRepo = makeRealRepo(base, "muted-worker-repo");
    mkdirSync(join(parentRepo, ".pi"), { recursive: true });
    writeFileSync(
      join(parentRepo, ".pi", "pi-config-settings.json"),
      JSON.stringify({ async_poll_interval_ms: 40, desktop_notifications: true }),
      "utf-8",
    );
    mkdirSync(join(workerRepo, ".pi"), { recursive: true });
    writeFileSync(
      join(workerRepo, ".pi", "pi-config-settings.json"),
      JSON.stringify({ desktop_notifications: false }),
      "utf-8",
    );
    clearSettingsCache();

    const received: Array<{ title: string; body: string; cwd?: string }> = [];
    const execCalls: Array<[string, string]> = [];
    setTerminalNotifyExecForTests((args) => execCalls.push(args));

    const { pi, events } = makeComsTestPi();
    const fakeAgent = {
      name: "worker",
      description: "worker",
      source: "package" as const,
      filePath: "/tmp/worker.md",
      systemPrompt: "worker",
    };
    const fakeSpawn = () =>
      Object.assign(new EventEmitter(), {
        pid: process.pid,
        stderr: { pipe() {} },
        unref() {},
      }) as any;

    const api = registerAsyncAgents(
      pi as any,
      (title, body, cwd) => {
        received.push({ title, body, cwd });
        terminalNotify(title, body, { cwd, argv: ["node", "pi"] });
      },
      {
        spawnProcess: fakeSpawn,
        discoverAgents: () => ({ agents: [fakeAgent] }),
      },
    );

    const liveCtx = {
      cwd: parentRepo,
      mode: "tui",
      hasUI: true,
      ui: { notify() {}, setStatus() {}, setWidget() {} },
      sessionManager: { getSessionId: () => "sess-async-notify" },
    };
    for (const h of events.get("session_start") ?? []) await h({}, liveCtx);

    try {
      const spawned = api.spawnAsyncAgent("worker", "check repo", workerRepo, [fakeAgent], { name: "WorkerJob" });
      const liveJob = api.getAsyncJobs().find((j) => j.id === spawned.id)!;
      const marker = JSON.parse(readFileSync(join(liveJob.workerDir, "session.json"), "utf-8"));
      const resultsDir = marker.resultsDir as string;
      mkdirSync(resultsDir, { recursive: true });
      writeFileSync(
        join(liveJob.workerDir, "status.json"),
        JSON.stringify({
          runId: spawned.id,
          state: "complete",
          agent: "worker",
          task: "check repo",
          startedAt: Date.now(),
          pid: process.pid,
          cwd: workerRepo,
        }),
      );
      writeFileSync(
        join(resultsDir, `${spawned.id}.json`),
        JSON.stringify({
          id: spawned.id,
          agent: "worker",
          task: "check repo",
          success: true,
          output: "done",
          exitCode: 0,
          durationMs: 120,
          cwd: workerRepo,
          workerDir: liveJob.workerDir,
        }),
      );

      const deadline = Date.now() + 5000;
      while (received.length < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }

      assert.equal(received.length, 1);
      assert.equal(received[0].cwd, workerRepo);
      assert.equal(execCalls.length, 0, "notification for muted workerRepo must be suppressed");
    } finally {
      for (const h of events.get("session_shutdown") ?? []) await h({});
    }
  });
});
