/**
 * #1653 — Focused single-behavior tests ensuring unit tests under NODE_TEST_CONTEXT
 * never auto-connect to the live host PiDash server or Podman bridge unless given
 * an explicitly isolated test port or temp bridge endpoint.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import {
  registerPidash,
  resolveIsolatedNodeTestPidashPort,
} from "../../../extensions/pidash/pidash.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

function saveAndSetEnv(overrides: Record<string, string | undefined>): () => void {
  const saved = new Map<string, string | undefined>();
  for (const [key, val] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  return () => {
    for (const [key, val] of saved) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  };
}

function createHarness() {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
  const pi = {
    events: new EventEmitter(),
    on: (name: string, fn: (event: unknown, ctx: unknown) => void) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    registerCommand: () => {},
    getThinkingLevel: () => "medium",
    getFlag: () => undefined,
  } as unknown as ExtensionAPI;
  const emit = (name: string, event: unknown, ctx: unknown) => {
    for (const fn of handlers.get(name) ?? []) fn(event, ctx);
  };
  return { pi, emit };
}

describe("NODE_TEST_CONTEXT PiDash auto-connect guard (#1653)", () => {
  it("blocks registerPidash from dialing host Podman bridge when NODE_TEST_CONTEXT is set", async () => {
    const dir = makeTempDir("pidash-guard-bridge-");
    const restoreEnv = saveAndSetEnv({
      NODE_TEST_CONTEXT: "child-v8",
      PI_SUBAGENT_CHILD: undefined,
      PI_PIDASH_DISABLE: undefined,
      PI_COMS_SUPERVISED_PEER: "1",
      PI_COMS_CONTAINER_NAME: "pi-peer-demo-worker-deadbeef",
      PI_COMS_PARENT_SESSION_ID: "100:/home/dev/git/pi-config",
      PI_PIDASH_BRIDGE_SOCK: "/opt/pidash-bridge/bridge.sock",
      PI_PIDASH_HOST: "127.0.0.1",
      PI_PIDASH_PORT: "19190",
    });
    const { pi, emit } = createHarness();
    let probeCalls = 0;
    let wsCalls = 0;
    const ctx = {
      mode: "rpc",
      hasUI: false,
      cwd: dir,
      model: null,
      sessionManager: { getEntries: () => [], getSessionFile: () => "" },
    };

    try {
      setGlobalSettingsPath(join(dir, "empty-global.json"));
      clearSettingsCache();

      registerPidash(pi, {
        reconnectPollIntervalMs: 25,
        probeHealthFn: async () => { probeCalls++; return true; },
        createWebSocketFn: () => { wsCalls++; throw new Error("unexpected websocket dial"); },
      });

      emit("session_start", { reason: "startup" }, ctx);
      emit("tool_result", { toolName: "bash" }, ctx);
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(probeCalls, 0);
      assert.equal(wsCalls, 0);
    } finally {
      emit("session_shutdown", {}, ctx);
      setGlobalSettingsPath(null);
      clearSettingsCache();
      restoreEnv();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks default-port TUI auto-connection under NODE_TEST_CONTEXT when no isolated port is configured", async () => {
    const dir = makeTempDir("pidash-guard-default-");
    const restoreEnv = saveAndSetEnv({
      NODE_TEST_CONTEXT: "child-v8",
      PI_SUBAGENT_CHILD: undefined,
      PI_PIDASH_DISABLE: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
      PI_PIDASH_BRIDGE_SOCK: undefined,
      PI_PIDASH_BRIDGE_URL: undefined,
      PI_PIDASH_BRIDGE_TOKEN: undefined,
      PI_PIDASH_PORT: undefined,
    });
    const { pi, emit } = createHarness();
    let probeCalls = 0;
    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd: dir,
      model: null,
      sessionManager: { getEntries: () => [], getSessionFile: () => "" },
    };

    try {
      setGlobalSettingsPath(join(dir, "empty-global.json"));
      clearSettingsCache();

      registerPidash(pi, {
        reconnectPollIntervalMs: 25,
        probeHealthFn: async () => { probeCalls++; return true; },
      });

      emit("session_start", { reason: "startup" }, ctx);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(probeCalls, 0);
    } finally {
      emit("session_shutdown", {}, ctx);
      setGlobalSettingsPath(null);
      clearSettingsCache();
      restoreEnv();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an inherited custom non-default PI_PIDASH_PORT captured at process startup", () => {
    const dir = makeTempDir("pidash-guard-init-port-");
    try {
      setGlobalSettingsPath(join(dir, "empty.json"));
      clearSettingsCache();
      const port = resolveIsolatedNodeTestPidashPort({
        cwd: dir,
        env: {
          NODE_TEST_CONTEXT: "child-v8",
          PI_PIDASH_PORT: "19222",
        },
        initialPidashPort: "19222",
      });
      assert.equal(port, null);
    } finally {
      setGlobalSettingsPath(null);
      clearSettingsCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks auto-connection to a non-loopback PI_PIDASH_HOST under NODE_TEST_CONTEXT", async () => {
    const dir = makeTempDir("pidash-guard-nonloopback-");
    const restoreEnv = saveAndSetEnv({
      NODE_TEST_CONTEXT: "child-v8",
      PI_SUBAGENT_CHILD: undefined,
      PI_PIDASH_DISABLE: undefined,
      PI_COMS_SUPERVISED_PEER: "1",
      PI_PIDASH_BRIDGE_SOCK: undefined,
      PI_PIDASH_HOST: "host.containers.internal",
      PI_PIDASH_PORT: "42222",
    });
    const { pi, emit } = createHarness();
    let probeCalls = 0;
    const ctx = {
      mode: "rpc",
      hasUI: false,
      cwd: dir,
      model: null,
      sessionManager: { getEntries: () => [], getSessionFile: () => "" },
    };

    try {
      const settingsPath = join(dir, "settings.json");
      writeFileSync(settingsPath, JSON.stringify({ pidash_port: 42222 }));
      setGlobalSettingsPath(settingsPath);
      clearSettingsCache();

      registerPidash(pi, {
        reconnectPollIntervalMs: 25,
        probeHealthFn: async () => { probeCalls++; return true; },
        createWebSocketFn: () => { throw new Error("unexpected websocket dial"); },
      });

      emit("session_start", { reason: "startup" }, ctx);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(probeCalls, 0);
    } finally {
      emit("session_shutdown", {}, ctx);
      setGlobalSettingsPath(null);
      clearSettingsCache();
      restoreEnv();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
