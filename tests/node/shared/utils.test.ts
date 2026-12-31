import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync, statSync } from "node:fs";

import { getProjectRunDir, isPiMetaInvocation, isPiOneshotInvocation } from "../../../extensions/orchestrator/utils.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("project run dir (#1020)", () => {
	it("getProjectRunDir creates the dir owner-only (0700)", () => {
		const cwd = makeTempDir("run-dir-");
		try {
			const mode = statSync(getProjectRunDir(cwd)).mode & 0o777;
			assert.equal(mode & 0o077, 0, `group/other must have no access, got ${mode.toString(8)}`);
		} finally { rmSync(cwd, { recursive: true, force: true }); }
	});
});

describe("isPiMetaInvocation", () => {
	for (const [args, expected] of [
		["--help", true], ["-h", true], ["--version", true], ["-v", true], ["", false],
		["-p --help", false], ["--mode json -p -h", false], ["-- --help", false],
	] as const) {
		it(`is ${expected} for "${args}"`, () => {
			assert.equal(isPiMetaInvocation(["node", "pi", ...args.split(" ").filter(Boolean)]), expected);
		});
	}
});

describe("isPiOneshotInvocation", () => {
	for (const [args, expected] of [
		["-p hi", true], ["--print hi", true], ["--mode json hi", true], ["--model litellm/x -p hi", true],
		["", false], ["--mode rpc", false], ["--mode=json hi", false], ["--print hi --mode=rpc", true],
		["--mode rpc -p hi", false], ["-p --mode rpc", false],
		["--mode rpc --mode json", true], ["--mode json --mode text", false], ["--mode json --mode text -p", true],
		["-- -p hi", true],
		["--name -p", false], ["--api-key --print", false], ["--mode -p", false], ["--model -p", false],
		["--provider -p", false], ["--session-id -p", false],
	] as const) {
		it(`is ${expected} for "${args}"`, () => {
			assert.equal(isPiOneshotInvocation(["node", "pi", ...args.split(" ").filter(Boolean)]), expected);
		});
	}
});
