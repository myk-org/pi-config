/** The claude-sdk provider in Podman peers (#2104). All tokens here are made up. */
import "../helpers/memory-machine.js";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { buildPeerSpawn } from "../../../extensions/coms/coms-peers.js";
import { buildPodmanRunArgs, prepareSandboxAgentDir } from "../../../scripts/podman-peer-image.mjs";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("starting a claude-sdk peer", () => {
  const spawn = (extra: object) => buildPeerSpawn("/opt/sup/coms-peer-supervisor.mjs", {
    cname: "worker", provider: "claude-sdk", model: "claude-sonnet-5-6", sandbox: "podman", image: "localhost/pi-peer:abcdef012345", env: {}, ...extra,
  });

  it("is refused in a container without a token, and says how to get one", () => {
    const plan = spawn({});
    assert.match(plan.ok ? "" : plan.message, /claude setup-token.*CLAUDE_CODE_OAUTH_TOKEN/);
  });

  it("treats an empty token as missing", () => {
    assert.equal(spawn({ env: { CLAUDE_CODE_OAUTH_TOKEN: " " } }).ok, false);
  });

  it("is allowed in a container with a token", () => {
    assert.equal(spawn({ env: { CLAUDE_CODE_OAUTH_TOKEN: "fake-token" } }).ok, true); // pragma: allowlist secret
  });

  it("needs no token without a container", () => {
    assert.equal(spawn({ sandbox: "off" }).ok, true);
  });

  it("needs no token for another provider", () => {
    assert.equal(spawn({ provider: "anthropic" }).ok, true);
  });
});

describe("peer container", () => {
  const runArgs = (extra: object) => buildPodmanRunArgs({
    imageTag: "localhost/pi-peer:abcdef012345", uid: 1000, gid: 1000, agentDir: "/tmp/agent", workspacePath: "/tmp/ws",
    cname: "worker-1", project: "demo", env: {}, ...extra,
  });

  it("passes the user's token by name only", () => {
    const args = runArgs({ env: { CLAUDE_CODE_OAUTH_TOKEN: "fake-token" } }); // pragma: allowlist secret
    assert.deepEqual([args.includes("CLAUDE_CODE_OAUTH_TOKEN"), args.join(" ").includes("fake-token")], [true, false]);
  });

});
