/** #968 G — browser-ops settings payload/apply round-trip (project scope only; global touches real home). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

import { join } from "node:path";
import { buildSettingsPayload, mcpList, validateSettingValue } from "../../../extensions/pidash/browser-ops.ts";
import { testApplySetting as applySetting } from "../helpers/settings-auth.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

function tempProject(): string {
  const dir = makeTempDir("pidash-settings-");
  execFileSync("git", ["init", "-q", dir], { env: isolatedGitEnv() });
  mkdirSync(join(dir, ".pi"), { recursive: true });
  return dir;
}

describe("browser-ops settings", () => {
  it("applySetting writes project file and round-trips through payload", () => {
    const dir = tempProject();
    try {
      const r1 = applySetting(dir, "project", "dco", true);
      assert.ok(r1.ok, r1.error);
      const file = join(dir, ".pi", "pi-config-settings.json");
      assert.ok(existsSync(file), "settings file created");
      const onDisk = JSON.parse(readFileSync(file, "utf-8"));
      assert.equal(onDisk.dco, true);

      const payload = buildSettingsPayload(dir, "project");
      assert.equal(payload.keys.find((k) => k.key === "dco")!.stored, true);

      // clear
      const r2 = applySetting(dir, "project", "dco", null);
      assert.ok(r2.ok, r2.error);
      const onDisk2 = JSON.parse(readFileSync(file, "utf-8"));
      assert.equal("dco" in onDisk2, false);
      const payload2 = buildSettingsPayload(dir, "project");
      assert.equal(payload2.keys.find((k) => k.key === "dco")!.stored, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const securitySettingCases: Array<{ key: string; valid: unknown; invalid: unknown }> = [
    { key: "dangerous_command_allowlist", valid: ["git push --force"], invalid: "not-a-list" },
    { key: "restricted_folders", valid: ["secrets/prod"], invalid: 123 },
    {
      key: "tool_permissions",
      valid: { "mcp__*": "ask", fetch_content: { "*": "ask", "github.com": "allow" } },
      invalid: { "mcp__*": "maybe" },
    },
    { key: "untrusted_tool_fencing", valid: false, invalid: "nope" },
  ];

  it("rejects schema-invalid values for security settings from PiDash", () => {
    const dir = tempProject();
    try {
      for (const { key, invalid } of securitySettingCases) {
        const bad = applySetting(dir, "project", key, invalid);
        assert.equal(bad.ok, false, `expected invalid value for ${key} to fail schema validation`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces global_only scope semantics in applySetting", () => {
    const dir = tempProject();
    try {
      const projectWrite = applySetting(dir, "project", "coms_peer_sandbox", "podman");
      assert.equal(projectWrite.ok, false);
      assert.match(projectWrite.error!, /global-only/);
      assert.equal(validateSettingValue("coms_peer_sandbox", "podman", "global"), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("malformed settings file refuses to save instead of being replaced", () => {
    const dir = tempProject();
    try {
      const file = join(dir, ".pi", "pi-config-settings.json");
      writeFileSync(file, "{ broken json !!");
      const res = applySetting(dir, "project", "dco", true);
      assert.equal(res.ok, false);
      assert.match(res.error!, /malformed/);
      // The user's broken file must still be intact — not rewritten
      assert.equal(readFileSync(file, "utf-8"), "{ broken json !!");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("unknown keys in the settings file survive a browser write", () => {
    const dir = tempProject();
    try {
      const file = join(dir, ".pi", "pi-config-settings.json");
      writeFileSync(file, JSON.stringify({ some_future_key: "keep me", dco: false }));
      const res = applySetting(dir, "project", "dco", true);
      assert.equal(res.ok, true);
      const after = JSON.parse(readFileSync(file, "utf-8"));
      assert.equal(after.dco, true);
      assert.equal(after.some_future_key, "keep me");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mcpList (#1481)", () => {
  it("parses servers with untruncated >250-char error from err.stdout when pi mcp list --json exits code 1", async () => {
    const longErr = `MCP_BROKEN_${"E".repeat(260)}_TAIL`;
    const payload = {
      servers: [
        { name: "healthy", state: "connected", tools: ["ping"] },
        { name: "broken", state: "error", error: longErr },
      ],
    };
    const runner = async () => {
      throw Object.assign(new Error("Command failed: pi mcp list --json"), {
        code: 1,
        stdout: JSON.stringify(payload),
        stderr: "1 server failed\n",
      });
    };
    const warns: unknown[][] = [];

    const res = await mcpList("/tmp", runner, { warn: (...args: unknown[]) => warns.push(args) });

    assert.equal(res.error, undefined);
    assert.equal(res.servers?.length, 2);
    const [healthy, broken] = res.servers as Array<{ name: string; state: string; tools?: string[]; error?: string }>;
    assert.deepEqual(healthy, { name: "healthy", state: "connected", tools: ["ping"] });
    assert.equal(broken.name, "broken");
    assert.equal(broken.state, "error");
    assert.equal(broken.error, longErr);
    assert.ok(broken.error!.length > 250);
    assert.deepEqual(warns, [["mcp_list_nonzero_parsed", { count: 2, code: 1, stderr: "1 server failed" }]]);
  });
});
