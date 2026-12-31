/** #968 C/G pure projections — coms peers payload + settings editor parsing. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildPidashComsPeersPayload } from "../../../extensions/coms/coms-shared.ts";
import { parseTypedSetting, displaySettingValue } from "../../../extensions/pidash/pidash-ui/src/lib/settings-edit.ts";

describe("buildPidashComsPeersPayload", () => {
  const sampleFixture = () => ({
    rows: [
      {
        project: "pi-config",
        name: "feature-manager",
        cwd: "/repo",
        purpose: "coord",
        model: "gemini-4-neon",
        endpoint: "/tmp/self.sock",
        busy: false,
        queueDepth: 0,
        contextUsedPct: 10,
      },
      {
        project: "pi-config",
        name: "peer-1481",
        cwd: "/repo/.worktrees/1481",
        purpose: "parity",
        model: "gemini-4-neon",
        endpoint: "/tmp/p1.sock",
        busy: true,
        queueDepth: 2,
        contextUsedPct: 45,
      },
      {
        project: "other-proj",
        name: "observer",
        cwd: "/other",
        purpose: "watch",
        model: "claude",
        endpoint: "/tmp/p2.sock",
        busy: false,
        queueDepth: 0,
        contextUsedPct: 5,
      },
    ],
    cards: [],
    supervisedKeys: new Set(["pi-config::peer-1481"]),
    self: { name: "feature-manager", project: "pi-config", endpoint: "/tmp/self.sock" },
    scope: "all" as const,
    ownProject: "pi-config",
  });

  it("marks only supervised peers as supervised", () => {
    const payload = buildPidashComsPeersPayload(sampleFixture());
    const other = payload.peers.find((p) => p.name === "observer");
    const sup = payload.peers.find((p) => p.name === "peer-1481");
    assert.equal(other?.supervised, false);
    assert.equal(sup?.supervised, true);
  });
});

describe("parseTypedSetting", () => {
  const key = (t: string, extra: Record<string, unknown> = {}): any => ({ key: "k", description: "", type: t, default: null, group: "G", stored: undefined, ...extra });

  it("rejects out-of-range values for allow_zero int keys", () => {
    const def = key("int", { min: 20, max: 99, allow_zero: true });
    assert.ok(parseTypedSetting("1", def).error);
    assert.ok(parseTypedSetting("19", def).error);
    assert.ok(parseTypedSetting("-1", def).error);
    assert.ok(parseTypedSetting("100", def).error);
  });

  it("int rejects trailing garbage instead of silently parsing a prefix", () => {
    // parseInt("12abc") === 12 — must be an error, not a silent 12 (Qodo R1)
    assert.ok(parseTypedSetting("12abc", key("int")).error);
    assert.ok(parseTypedSetting("1.5", key("int")).error);
    assert.deepEqual(parseTypedSetting("-3", key("int")), { value: -3 });
  });

  it("agent_overrides parses a JSON object and rejects strings/arrays", () => {
    const def = key("agent_overrides");
    assert.deepEqual(
      parseTypedSetting('{"worker": {"model": "claude-opus-4-6"}}', def),
      { value: { worker: { model: "claude-opus-4-6" } } },
    );
    assert.ok(parseTypedSetting("worker=claude", def).error);
    assert.ok(parseTypedSetting('["worker"]', def).error);
    assert.ok(parseTypedSetting("{broken", def).error);
  });

  it("tool_permissions rejects invalid actions or shapes", () => {
    const def = key("tool_permissions", { key: "tool_permissions" });
    assert.ok(parseTypedSetting('["bad"]', def).error);
    assert.ok(parseTypedSetting('{"mcp__*": "maybe"}', def).error);
    assert.ok(parseTypedSetting('{"fetch_content": {"*": "bogus"}}', def).error);
    assert.ok(parseTypedSetting('{" ": "allow"}', def).error);
  });

  it("string_list parses JSON string arrays", () => {
    assert.deepEqual(
      parseTypedSetting('["git push --force", "echo a,b"]', key("string_list")),
      { value: ["git push --force", "echo a,b"] },
    );
  });

  it("displaySettingValue preserves comma-containing entries as JSON for lossless round-trip", () => {
    const entries = ["rm -rf /tmp/a,b", "echo ok"];
    const formatted = displaySettingValue(entries);
    assert.equal(formatted, JSON.stringify(entries));
    assert.deepEqual(parseTypedSetting(formatted, key("string_list")), { value: entries });
  });
});
