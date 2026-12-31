/**
 * Pidash session_start lastCtx / switchCtx — reconnect after /new|/resume|/reload.
 * Run with: npx tsx --test tests/node/pidash/pidash-session-start.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	firstLiveExtensionCtx,
	resolveSessionStartCtx,
} from "../../../extensions/shared/live-ctx.js";

function staleCtx(): { readonly mode: string; readonly cwd: string } {
	return {
		get mode(): string {
			throw new Error("This extension ctx is stale after session replacement or reload");
		},
		get cwd(): string {
			throw new Error("This extension ctx is stale after session replacement or reload");
		},
	};
}

describe("handleSessionStart switchCtx", () => {
	it("does not read stale incoming cwd; falls back to live lastCtx for session_switch", () => {
		const previous = { mode: "tui", cwd: "/old" };
		const r = resolveSessionStartCtx(previous, staleCtx());
		assert.equal(r.execCtx, previous);
		assert.equal(r.switchCtx, previous);
		assert.equal(r.switchCtx?.cwd, "/old");
	});
});

describe("browser command ctx selection", () => {
	it("skips stale execCtx and uses a later live lastCtx", () => {
		const live = { mode: "tui", cwd: "/live" };
		assert.equal(firstLiveExtensionCtx(staleCtx(), live), live);
	});
});
