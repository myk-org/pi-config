/**
 * Unit tests for Pi 1.8.0+ off-transcript usage recording (`pi.appendUsage()`).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  appendModelUsageRecords,
  appendSessionUsage,
  createModelUsageAccumulator,
  normalizeUsage,
} from "../../../extensions/orchestrator/usage-recording.js";
import { registerAdvisor } from "../../../extensions/orchestrator/advisor.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";

describe("normalizeUsage", () => {
  it("normalizes a full provider Usage object and preserves optional fields", () => {
    const res = normalizeUsage({
      input: 100,
      output: 50,
      cacheRead: 20,
      cacheWrite: 10,
      cacheWrite1h: 5,
      reasoning: 15,
      totalTokens: 180,
      cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033, totalFromProvider: true },
    });
    assert.deepEqual(res, {
      input: 100,
      output: 50,
      cacheRead: 20,
      cacheWrite: 10,
      cacheWrite1h: 5,
      reasoning: 15,
      totalTokens: 180,
      cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033, totalFromProvider: true },
    });
  });

  it("derives totalTokens and cost.total when omitted and returns null for empty usage", () => {
    const derived = normalizeUsage({ input: 40, output: 10, cost: { input: 0.01, output: 0.02 } });
    assert.equal(derived?.totalTokens, 50);
    assert.equal(derived?.cost.total, 0.03);
    assert.equal(normalizeUsage({ input: 0, output: 0, totalTokens: 0, cost: { total: 0 } }), null);
    assert.equal(normalizeUsage(null), null);
  });
});

describe("createModelUsageAccumulator", () => {
  it("accumulates multi-turn usage per (provider, model) and handles failover splits", () => {
    const acc = createModelUsageAccumulator();
    acc.add({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: {
        input: 100,
        output: 40,
        cacheRead: 50,
        cacheWrite: 10,
        reasoning: 12,
        totalTokens: 200,
        cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033, totalFromProvider: true },
      },
    });
    acc.add({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: {
        input: 60,
        output: 20,
        cacheRead: 30,
        cacheWrite: 0,
        reasoning: 8,
        totalTokens: 110,
        cost: { input: 0.0006, output: 0.001, cacheRead: 0.0001, cacheWrite: 0, total: 0.0017, totalFromProvider: false },
      },
    });
    acc.add(
      {
        model: "gemini-2.5-pro",
        usage: {
          input: 80,
          output: 20,
          totalTokens: 100,
          cost: { input: 0.0005, output: 0.0005, total: 0.001, totalFromProvider: true },
        },
      },
      { provider: "google-vertex" },
    );

    const records = acc.toRecords();
    assert.equal(records.length, 2);

    const claude = records.find((r) => r.provider === "anthropic");
    assert.ok(claude);
    assert.equal(claude.model, "claude-sonnet-4-5");
    assert.equal(claude.usage.input, 160);
    assert.equal(claude.usage.output, 60);
    assert.equal(claude.usage.cacheRead, 80);
    assert.equal(claude.usage.cacheWrite, 10);
    assert.equal(claude.usage.reasoning, 20);
    assert.equal(claude.usage.totalTokens, 310);
    assert.ok(Math.abs(claude.usage.cost.total - 0.005) < 1e-9);
    // Mixed provider/catalog turns must clear totalFromProvider.
    assert.equal(claude.usage.cost.totalFromProvider, undefined);

    const gemini = records.find((r) => r.provider === "google-vertex");
    assert.ok(gemini);
    assert.equal(gemini.model, "gemini-2.5-pro");
    assert.equal(gemini.usage.cost.totalFromProvider, true);
  });
});

describe("appendSessionUsage & appendModelUsageRecords", () => {
  it("appends records via pi.appendUsage() and skips when persistSession double-count guard is set", () => {
    const appended: any[] = [];
    const pi = {
      appendUsage(record: any) {
        appended.push(record);
      },
    };

    const acc = createModelUsageAccumulator();
    acc.add({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.001 } },
    });
    const records = acc.toRecords();

    // Persisted session must be skipped to prevent double-counting in usage_db.py.
    assert.equal(appendModelUsageRecords(pi, records, { kind: "subagent", note: "worker", skip: true }), 0);
    assert.equal(appended.length, 0);

    // Ephemeral session records cleanly.
    assert.equal(appendModelUsageRecords(pi, records, { kind: "subagent", note: "worker", skip: false }), 1);
    assert.equal(appended.length, 1);
    assert.equal(appended[0].kind, "subagent");
    assert.equal(appended[0].note, "worker");
    assert.equal(appended[0].provider, "anthropic");
    assert.equal(appended[0].model, "claude-sonnet-4-5");
    assert.equal(appended[0].usage.totalTokens, 15);
  });

  it("swallows pi.appendUsage() errors and returns false cleanly", () => {
    const throwingPi = {
      appendUsage() {
        throw new Error("session closed");
      },
    };
    const ok = appendSessionUsage(throwingPi, {
      kind: "advisor",
      provider: "openai",
      model: "gpt-5",
      usage: { input: 5, output: 5, totalTokens: 10, cost: { total: 0.0005 } },
    });
    assert.equal(ok, false);
  });
});

describe("advisor pi.appendUsage integration", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("records advisor usage via pi.appendUsage({ kind: 'advisor', ... }) after modelRegistry.complete()", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "pi-usage-rec-"));
    tempDirs.push(tmpRoot);
    mkdirSync(join(tmpRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(tmpRoot, ".pi", "pi-config-settings.json"),
      JSON.stringify({ advisor_enabled: true, advisor_interval_turns: 1 }),
    );
    setGlobalSettingsPath(join(tmpRoot, "global-settings.json"));
    clearSettingsCache();

    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const appended: any[] = [];
    const pi = {
      on(event: string, fn: (...args: any[]) => any) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      appendUsage(record: any) {
        appended.push(record);
      },
    } as any;

    let settledResolve: (() => void) | null = null;
    const settled = new Promise<void>((resolve) => {
      settledResolve = resolve;
    });

    registerAdvisor(pi, {
      completeFn: async () =>
        ({
          role: "assistant",
          content: [{ type: "text", text: JSON.stringify({ status: "clean" }) }],
          stopReason: "stop",
          usage: {
            input: 250,
            output: 30,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 280,
            cost: { input: 0.001, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.0015 },
          },
        }) as any,
      onCheckSettled: () => {
        settledResolve?.();
      },
    });

    const ctx = {
      cwd: tmpRoot,
      hasUI: true,
      mode: "tui",
      model: { provider: "anthropic", id: "claude-sonnet-4-5" },
      modelRegistry: { hasConfiguredAuth: () => true },
      sessionManager: { getSessionId: () => "sess-usage-test" },
    };

    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
    for (const h of handlers.get("input") ?? []) await h({ text: "check usage", source: "interactive" }, ctx);
    for (const h of handlers.get("turn_end") ?? []) {
      await h(
        {
          turnIndex: 0,
          outcome: "completed",
          message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
          toolResults: [],
        },
        ctx,
      );
    }

    await settled;
    for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);

    assert.equal(appended.length, 1);
    assert.equal(appended[0].kind, "advisor");
    assert.equal(appended[0].provider, "anthropic");
    assert.equal(appended[0].model, "claude-sonnet-4-5");
    assert.equal(appended[0].usage.totalTokens, 280);
    assert.equal(appended[0].usage.cost.total, 0.0015);
    assert.equal(appended[0].note, "interval");
  });
});
