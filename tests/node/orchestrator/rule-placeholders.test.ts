/**
 * Placeholder substitution and conditional rule assembly.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	evaluateConditionalBlocks,
	parseRuleFrontmatter,
	parseRuleScope,
	matchRuleGlob,
	matchRuleKeyword,
	matchLazyRule,
	rulePassesFrontmatterGate,
	assembleRuleText,
} from "../../../extensions/orchestrator/rule-placeholders.js";

describe("evaluateConditionalBlocks", () => {
	const knownKeys = ["review_loop_enforcement", "mode", "count"];

	it("supports nesting", () => {
		const resolve = (key: string) => {
			if (key === "review_loop_enforcement") return true;
			if (key === "mode") return "strict";
			return undefined;
		};
		const text =
			"{{IF:review_loop_enforcement}}outer {{IF:mode==strict}}inner{{/IF}} end{{/IF}}";
		assert.equal(evaluateConditionalBlocks(text, resolve, { knownKeys }), "outer inner end");
		const resolveLoose = (key: string) => {
			if (key === "review_loop_enforcement") return true;
			if (key === "mode") return "loose";
			return undefined;
		};
		assert.equal(evaluateConditionalBlocks(text, resolveLoose, { knownKeys }), "outer  end");
	});

	it("leaves unbalanced markers as-is, warns, does not throw", () => {
		const warnings: string[] = [];
		const openOnly = "start {{IF:mode}}body";
		assert.equal(
			evaluateConditionalBlocks(openOnly, () => true, {
				knownKeys,
				onWarn: (msg) => warnings.push(msg),
			}),
			openOnly,
		);
		assert.ok(warnings.some((w) => w.includes("unbalanced")));

		warnings.length = 0;
		const strayClose = "a {{/IF}} b";
		assert.equal(
			evaluateConditionalBlocks(strayClose, () => true, {
				knownKeys,
				onWarn: (msg) => warnings.push(msg),
			}),
			strayClose,
		);
		assert.ok(warnings.some((w) => w.includes("unbalanced")));
	});
});

describe("parseRuleFrontmatter", () => {

	it("parses YAML block lists alongside scalar keys (#1415)", () => {
		const raw = [
			"---",
			"alwaysApply: false",
			"globs:",
			'  - "**/*.py"',
			'  - "Dockerfile*"',
			"tools:",
			"  - bash",
			"  - edit",
			"---",
			"# Python & Docker Rule",
		].join("\n");
		const { attrs, body } = parseRuleFrontmatter(raw);
		assert.equal(attrs.alwaysApply, "false");
		assert.deepEqual(JSON.parse(attrs.globs), ["**/*.py", "Dockerfile*"]);
		assert.deepEqual(JSON.parse(attrs.tools), ["bash", "edit"]);
		assert.equal(body, "# Python & Docker Rule");
	});
});

describe("scoped lazy rule parsing (#1415)", () => {

	it("matches keyword boundaries case-insensitively with matchRuleKeyword (#1684)", () => {
		assert.equal(matchRuleKeyword("Please check COMS status", "coms"), true);
		assert.equal(matchRuleKeyword("Run /coms in terminal", "coms"), true);
		assert.equal(matchRuleKeyword("Call coms_send to notify", "coms"), true);
		assert.equal(matchRuleKeyword("This becomes faster", "coms"), false);
		assert.equal(matchRuleKeyword("Welcome aboard", "coms"), false);

		assert.equal(matchRuleKeyword("List active peers", "peer*"), true);
		assert.equal(matchRuleKeyword("Spawn a worker", "spawn*"), true);
		assert.equal(matchRuleKeyword("spawning agents", "spawn*"), true);
		assert.equal(matchRuleKeyword("pioneer work", "peer*"), false);
	});

	it("preserves brace-expansion globs in unquoted inline lists", () => {
		const scope = parseRuleScope({ globs: "[**/*.{ts,tsx}, 'Dockerfile*']" });
		assert.deepEqual(scope.globs, ["**/*.{ts,tsx}", "Dockerfile*"]);
		assert.equal(matchRuleGlob("src/App.tsx", scope.globs[0]), true);
		assert.equal(matchRuleGlob("src/App.ts", scope.globs[0]), true);
		assert.equal(matchRuleGlob("src/App.py", scope.globs[0]), false);
	});

	it("matches POSIX globs against nested paths or basenames", () => {
		assert.equal(matchRuleGlob("app.py", "**/*.py"), true);
		assert.equal(matchRuleGlob("src/pkg/app.py", "**/*.py"), true);
		assert.equal(matchRuleGlob("src/pkg/app.ts", "**/*.py"), false);
		assert.equal(matchRuleGlob("Dockerfile", "Dockerfile*"), true);
		assert.equal(matchRuleGlob("docker/Dockerfile.prod", "Dockerfile*"), true);
		assert.equal(matchRuleGlob("./src/a/b.ts", "src/**/*.ts"), true);
	});

	it("requires both tool name plus file path when tools plus globs are set", () => {
		const both = { globs: ["**/*.py"], tools: ["edit", "write"] };
		assert.equal(matchLazyRule(both, { toolName: "edit", paths: ["src/main.py"] }), true);
		assert.equal(matchLazyRule(both, { toolName: "read", paths: ["src/main.py"] }), false);
		assert.equal(matchLazyRule(both, { toolName: "edit", paths: ["README.md"] }), false);
		assert.equal(matchLazyRule(both, { paths: ["src/main.py"] }), false);
	});
});

describe("rulePassesFrontmatterGate", () => {
	const knownKeys = ["review_loop_enforcement", "dco"];

	it("ANDs requires_setting with requires when both present", () => {
		const attrs = { requires_setting: "dco", requires: "coms_active" };
		assert.equal(
			rulePassesFrontmatterGate(attrs, {
				resolveSetting: () => true,
				featurePredicates: { coms_active: () => true },
				knownKeys,
			}),
			true,
		);
		assert.equal(
			rulePassesFrontmatterGate(attrs, {
				resolveSetting: () => true,
				featurePredicates: { coms_active: () => false },
				knownKeys,
			}),
			false,
		);
		assert.equal(
			rulePassesFrontmatterGate(attrs, {
				resolveSetting: () => false,
				featurePredicates: { coms_active: () => true },
				knownKeys,
			}),
			false,
		);
	});
});

describe("assembleRuleText", () => {
	const knownKeys = ["review_loop_enforcement", "dco"];

	function baseOpts(overrides: Partial<{
		resolve: (key: string) => unknown;
		featurePredicates: Record<string, () => boolean>;
		reviewLoopMaxCycles: number;
		onWarn: (msg: string) => void;
		onSkip: (info: { attrs: Record<string, string>; index: number }) => void;
		onInclude: (info: { attrs: Record<string, string>; index: number }) => void;
	}> = {}) {
		return {
			resolve: (key: string) => (key === "review_loop_enforcement" ? true : false),
			knownKeys,
			featurePredicates: { coms_active: () => false },
			reviewLoopMaxCycles: 3,
			...overrides,
		};
	}

	it("does not cross-file match IF open/close (per-body evaluation)", () => {
		const warnings: string[] = [];
		const contents = [
			"# File A\n{{IF:review_loop_enforcement}}\ngated-a\n",
			"# Middle package rule — must NOT be stripped\nmiddle-keep\n",
			"gated-b\n{{/IF}}\n# File C\n",
		];
		const result = assembleRuleText(contents, baseOpts({
			resolve: () => false,
			onWarn: (msg) => warnings.push(msg),
		}));
		// Unbalanced in each file → leave as-is / warn; middle content preserved
		assert.match(result, /middle-keep/);
		assert.match(result, /File A/);
		assert.ok(warnings.some((w) => w.includes("unbalanced")));
	});
});
