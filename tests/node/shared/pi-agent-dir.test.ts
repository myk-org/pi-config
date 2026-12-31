/**
 * Unit tests for Pi 1.7.0 `--agent-dir` CLI flag parsing, resolution precedence,
 * and child-process env propagation (`extensions/shared/pi-agent-dir.ts`).
 */

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  extractAgentDirFromArgv,
  resolvePiAgentDir,
  withPropagatedPiAgentDirEnv,
} from "../../../extensions/shared/pi-agent-dir.js";

describe("extractAgentDirFromArgv", () => {
  for (const [argv, expected] of [
    [["--model", "gpt-5", "--agent-dir", "/a"], "/a"],
    [["--agent-dir=  /a  ", "-p"], "/a"],
    [["--agent-dir", "/first", "--agent-dir=/second"], "/second"],
    [["--", "--agent-dir", "/a"], undefined],
    [["--agent-dir", "/a", "--", "--agent-dir", "/b"], "/a"],
    [["--model", "foo", "--agent-dir"], undefined],
    [["--agent-dir", "--mode", "json"], undefined],
    [["--agent-dir", "   "], undefined],
    [["--agent-dir", "/a", "--agent-dir="], "/a"],
    [["--system-prompt", "--agent-dir=/fake"], undefined],
    [["--system-prompt", "--agent-dir=/fake", "--agent-dir", "/a"], "/a"],
    [["--agent-dir=/a", "--session", "--agent-dir=/fake"], "/a"],
  ] as Array<[string[], string | undefined]>) {
    it(`finds ${expected} in ${argv.join(" ")}`, () => assert.equal(extractAgentDirFromArgv(argv), expected));
  }
});

describe("resolvePiAgentDir", () => {
  const prevEnv = process.env.PI_CODING_AGENT_DIR;
  const prevArgv = [...process.argv];

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevEnv;
    process.argv.splice(0, process.argv.length, ...prevArgv);
  });

  it("prefers CLI --agent-dir over PI_CODING_AGENT_DIR", () => {
    process.env.PI_CODING_AGENT_DIR = "/env/agent";
    assert.equal(
      resolvePiAgentDir(undefined, ["--agent-dir", "/cli/agent"]),
      "/cli/agent",
    );
  });

  it("resolves relative --agent-dir to the same absolute path as child env propagation", () => {
    delete process.env.PI_CODING_AGENT_DIR;
    const argv = ["--agent-dir", "relative/agent"];
    assert.equal(resolvePiAgentDir(undefined, argv), resolve("relative/agent"));
    assert.equal(
      resolvePiAgentDir(undefined, argv),
      withPropagatedPiAgentDirEnv({}, argv).PI_CODING_AGENT_DIR,
    );
  });
});

describe("withPropagatedPiAgentDirEnv", () => {
  it("overrides inherited PI_CODING_AGENT_DIR with CLI --agent-dir", () => {
    const env = withPropagatedPiAgentDirEnv(
      { PI_CODING_AGENT_DIR: "/env/agent" },
      ["--agent-dir=/cli/agent"],
    );
    assert.equal(env.PI_CODING_AGENT_DIR, "/cli/agent");
  });
});
