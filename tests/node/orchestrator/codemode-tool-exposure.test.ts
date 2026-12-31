/**
 * Unit tests for Pi 1.6 codemode tool exposure, namespaces, MCP-style annotations,
 * and automatic `codemode` activation (#1451).
 *
 * Run with: npx tsx --test tests/node/orchestrator/codemode-tool-exposure.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  CODEMODE_TOOL_NAME,
  ensureCodemodeActive,
  isCodemodeExcludedByArgv,
} from "../../../extensions/orchestrator/codemode-activation.js";
import { TOOL_NAMESPACES } from "../../../extensions/shared/tool-namespaces.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

function createMockPi(opts: {
  initialTools?: Array<Record<string, any>>;
  initialActive?: string[];
  settings?: Record<string, any>;
} = {}) {
  const registered = new Map<string, any>();
  for (const t of opts.initialTools ?? []) registered.set(t.name, t);
  let activeTools = [...(opts.initialActive ?? ["read", "bash", "edit", "write"])];
  let setActiveCalls = 0;
  const handlers = new Map<string, Array<(...args: any[]) => any>>();

  const pi: Record<string, any> = {
    registerTool: (tool: any) => {
      registered.set(tool.name, tool);
    },
    registerCommand: () => {},
    registerShortcut: () => {},
    registerFlag: () => {},
    registerEntryRenderer: () => {},
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    getFlag: () => undefined,
    appendEntry: () => {},
    sendMessage: () => {},
    getAllTools: () => [...registered.values()],
    getActiveTools: () => [...activeTools],
    setActiveTools: (names: string[]) => {
      setActiveCalls++;
      activeTools = [...names];
    },
    getSettings: () => opts.settings ?? {},
    on: (event: string, fn: (...args: any[]) => any) => {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    events: {
      on: () => () => {},
      emit: () => {},
    },
  };

  const emit = async (event: string, ...args: any[]) => {
    for (const fn of handlers.get(event) ?? []) {
      await fn(...args);
    }
  };

  return {
    pi: pi as unknown as ExtensionAPI,
    registered,
    getActive: () => [...activeTools],
    getSetActiveCalls: () => setActiveCalls,
    emit,
  };
}

describe("session_start codemode auto-activation (#1451)", () => {
  const sampleFallbackTools = [
    { name: CODEMODE_TOOL_NAME, exposure: "model-only", reachesTools: () => [] },
    { name: "TaskCreate", exposure: "codemode", namespace: TOOL_NAMESPACES.tasks },
    { name: "memory_search", exposure: "codemode", namespace: TOOL_NAMESPACES.memory },
    { name: "memory_dream", exposure: "deferred", namespace: TOOL_NAMESPACES.memory },
    { name: "trail_find_code", exposure: "codemode", namespace: TOOL_NAMESPACES.trail },
    { name: "cron_manage", exposure: "codemode", namespace: TOOL_NAMESPACES.runtime },
    { name: "coms_start", exposure: "codemode", namespace: TOOL_NAMESPACES.coms },
    { name: "coms_send", exposure: "codemode", namespace: TOOL_NAMESPACES.coms, defaultActive: false },
    { name: "mcp__external__ping", exposure: "codemode", namespace: { name: "mcp__external" } },
  ];

  it("detects CLI flags that exclude codemode via isCodemodeExcludedByArgv", () => {
    assert.equal(isCodemodeExcludedByArgv(["node", "pi", "--no-tools"]), true);
    assert.equal(isCodemodeExcludedByArgv(["node", "pi", "-nt"]), true);
    assert.equal(isCodemodeExcludedByArgv(["node", "pi", "--exclude-tools", "codemode"]), true);
    assert.equal(isCodemodeExcludedByArgv(["node", "pi", "--exclude-tools=code*"]), true);
    assert.equal(isCodemodeExcludedByArgv(["node", "pi", "-xt", "read,*mode"]), true);
    assert.equal(isCodemodeExcludedByArgv(["node", "pi", "--tools", "-codemode"]), true);
    assert.equal(isCodemodeExcludedByArgv(["node", "pi", "--tools", "read,bash"]), true);
    assert.equal(isCodemodeExcludedByArgv(["node", "pi", "--tools", "read,codemode"]), false);
    assert.equal(isCodemodeExcludedByArgv(["node", "pi", "--tools", "+codemode"]), false);
    assert.equal(isCodemodeExcludedByArgv(["node", "pi", "--", "--no-tools"]), false);
  });

  it("keeps explicitly excluded tools omitted during codemode-excluded fallback", () => {
    const { pi, getActive } = createMockPi({
      initialTools: sampleFallbackTools,
      initialActive: ["read", "bash"],
    });

    const res = ensureCodemodeActive(pi, ["node", "pi", "--exclude-tools", "codemode,cron_manage"]);
    assert.deepEqual(res, { activated: false, reason: "excluded", fallbackCount: 5 });
    assert.equal(getActive().includes("cron_manage"), false);
    assert.equal(getActive().includes("TaskCreate"), true);
  });

  it("does not activate fallback tools when --no-tools is passed", () => {
    const { pi, getActive } = createMockPi({
      initialTools: sampleFallbackTools,
      initialActive: [],
    });

    assert.deepEqual(ensureCodemodeActive(pi, ["node", "pi", "--no-tools"]), {
      activated: false,
      reason: "excluded",
    });
    assert.deepEqual(getActive(), []);
  });

  it("does not activate fallback tools when an explicit --tools allowlist omits codemode", () => {
    const { pi, getActive } = createMockPi({
      initialTools: sampleFallbackTools,
      initialActive: ["read", "bash"],
    });

    assert.deepEqual(ensureCodemodeActive(pi, ["node", "pi", "--tools", "read,bash"]), {
      activated: false,
      reason: "excluded",
    });
    assert.deepEqual(getActive(), ["read", "bash"]);
  });

  it("preserves gated COMS tools explicitly selected via --tools allowlist when codemode activates", () => {
    const { pi, getActive } = createMockPi({
      initialTools: [
        { name: CODEMODE_TOOL_NAME, exposure: "model-only", reachesTools: () => [] },
        { name: "coms_send", exposure: "codemode", namespace: TOOL_NAMESPACES.coms },
      ],
      initialActive: ["read", "coms_send"],
    });

    ensureCodemodeActive(pi, ["node", "pi", "--tools", "read,codemode,coms_send"]);
    assert.deepEqual(getActive(), ["read", "coms_send", CODEMODE_TOOL_NAME]);
  });
});
