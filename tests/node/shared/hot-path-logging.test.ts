/**
 * Hot paths must stay quiet with debug on: an unchanged state is logged once, not on every
 * render, refresh or level lookup (issue #2092).
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveSetting, setSettingsLogger } from "../../../extensions/orchestrator/project-settings.js";
import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import { TaskWidget } from "../../../extensions/pitasks/task-widget.js";
import {
  clearLogLevelCache,
  getPiLogPath,
  isLevelEnabled,
  setGlobalSessionId,
  setLogLevelDiagnosticLogger,
  setLogLevelPin,
} from "../../../extensions/shared/file-logger.js";
import { createWsHub } from "../../../scripts/ws-hub/hub.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const SETTINGS_FILE = "pi-config-settings.json";
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SID: process.env.__PI_CONFIG_SESSION_ID };
const savedGlobalSid = globalThis.__piConfigSessionId;

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function logLines(name: string): string[] {
  const file = getPiLogPath(name);
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, "utf-8").split("\n").filter(Boolean);
}

describe("hot path logging", () => {
  beforeEach(() => {
    const home = makeTempDir("hot-path-log-home-");
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    setGlobalSessionId("hot-path-log");
    clearLogLevelCache();
  });

  afterEach(() => {
    restoreEnv("HOME", savedEnv.HOME);
    restoreEnv("USERPROFILE", savedEnv.USERPROFILE);
    restoreEnv("__PI_CONFIG_SESSION_ID", savedEnv.SID);
    globalThis.__piConfigSessionId = savedGlobalSid;
    setLogLevelPin("pitasks", null);
    setLogLevelPin("pi-ws-hub", null);
    setLogLevelDiagnosticLogger({ info: () => {} });
    setSettingsLogger({});
    clearLogLevelCache();
  });

  it("writes nothing when an unchanged task list is rendered again", () => {
    setLogLevelPin("pitasks", "debug");
    const store = new TaskStore();
    store.create("Task one", "body", { type: "local", origin: "system", session: "", project: "" });
    const widget = new TaskWidget(store);
    let render: (() => string[]) | undefined;
    try {
      const theme = { fg: (_c: string, text: string) => text, strikethrough: (text: string) => text };
      widget.setUICtx({
        setWidget(_name: string, value: any) {
          if (value) render = value({ terminal: { columns: 200 }, requestRender() {} }, theme).render;
        },
      });
      widget.update();
      assert.ok(render);
      render();
      const before = logLines("pitasks");
      assert.ok(before.some((line) => line.includes("widget_update")), "the first state must be logged");

      widget.update();
      render();
      assert.deepEqual(logLines("pitasks"), before);

      store.create("Task two", "body", { type: "local", origin: "system", session: "", project: "" });
      widget.update();
      assert.ok(logLines("pitasks").slice(before.length).some((line) => line.includes("widget_update")), "a change must be logged");
    } finally {
      widget.dispose();
    }
  });

  it("logs an audited setting only when its value source changes", () => {
    const project = makeTempDir("hot-path-log-project-");
    const messages: unknown[] = [];
    setSettingsLogger({ debug: (_msg, context) => messages.push(context) });

    resolveSetting(project, "log_coms", { audit: true });
    assert.equal(messages.length, 0, "a default is not reported");

    mkdirSync(join(project, ".pi"));
    writeFileSync(join(project, ".pi", SETTINGS_FILE), '{"log_coms":"debug"}');
    resolveSetting(project, "log_coms", { audit: true, verifyFresh: true });
    resolveSetting(project, "log_coms", { audit: true });
    assert.equal(messages.length, 1);
  });

  it("logs an audited setting again when only its value changed", () => {
    const project = makeTempDir("hot-path-log-project-");
    mkdirSync(join(project, ".pi"));
    const messages: unknown[] = [];
    setSettingsLogger({ debug: (_msg, context) => messages.push(context) });
    for (const level of ["debug", "warn"]) {
      writeFileSync(join(project, ".pi", SETTINGS_FILE), JSON.stringify({ log_coms: level }));
      resolveSetting(project, "log_coms", { audit: true, verifyFresh: true });
    }
    assert.equal(messages.length, 2);
  });

  it("logs a resolved level once while it stays the same", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const reported: unknown[] = [];
    setLogLevelDiagnosticLogger({ info: (_msg, context) => reported.push(context) });

    isLevelEnabled("coms", "debug");
    assert.equal(reported.length, 0, "a default is not reported");
    const previous = process.env.PI_LOG_COMS;
    process.env.PI_LOG_COMS = "warn";
    t.after(() => { if (previous === undefined) delete process.env.PI_LOG_COMS; else process.env.PI_LOG_COMS = previous; });
    for (let i = 0; i < 2; i++) {
      t.mock.timers.tick(31_000);
      isLevelEnabled("coms", "debug");
    }
    assert.equal(reported.length, 1);
  });

  it("warns once per connection about events sent before hello", async () => {
    setLogLevelPin("pi-ws-hub", "warn");
    const hub = createWsHub();
    const socket = Object.assign(new EventEmitter(), { readyState: 1, send() {}, close() {} });
    try {
      hub.attachPeerSocket(socket as any, { remoteCaller: false, isLoopback: true, token: null, remoteMachine: null } as any);
      const frame = JSON.stringify({ type: "event", domain: "runtime", event: "async.event", payload: {}, ts: new Date(0).toISOString() });
      socket.emit("message", frame);
      socket.emit("message", frame);
      const warnings = logLines("pi-ws-hub").filter((line) => line.includes("ws_hub_peer_event_before_hello"));
      assert.equal(warnings.length, 1);
    } finally {
      await (hub as any).close?.();
    }
  });
});
