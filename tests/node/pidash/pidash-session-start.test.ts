/**
 * Pidash session_start lastCtx / switchCtx — reconnect after /new|/resume|/reload.
 * Run with: npx tsx --test tests/node/pidash/pidash-session-start.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	firstLiveExtensionCtx,
	lastCtxAfterSessionStart,
	resolveSessionStartCtx,
} from "../../../extensions/shared/live-ctx.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { registerPidash } from "../../../extensions/pidash/pidash.js";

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

describe("handleSessionStart lastCtx", () => {
	it("replaces lastCtx with a live session_start ctx", () => {
		const previous = { mode: "tui", cwd: "/old" };
		const incoming = { mode: "tui", cwd: "/new" };
		assert.equal(lastCtxAfterSessionStart(previous, incoming), incoming);
	});

	it("keeps previous lastCtx when incoming ctx is stale", () => {
		const previous = { mode: "tui", cwd: "/old" };
		assert.equal(lastCtxAfterSessionStart(previous, staleCtx()), previous);
	});

	it("does not invent lastCtx from a stale first session_start", () => {
		assert.equal(lastCtxAfterSessionStart(null, staleCtx()), null);
	});
});

describe("handleSessionStart switchCtx", () => {
	it("uses live incoming for execCtx and session_switch", () => {
		const previous = { mode: "tui", cwd: "/old" };
		const incoming = { mode: "tui", cwd: "/new" };
		const r = resolveSessionStartCtx(previous, incoming);
		assert.equal(r.execCtx, incoming);
		assert.equal(r.switchCtx, incoming);
		assert.equal(r.switchCtx?.cwd, "/new");
	});

	it("does not read stale incoming cwd; falls back to live lastCtx for session_switch", () => {
		const previous = { mode: "tui", cwd: "/old" };
		const r = resolveSessionStartCtx(previous, staleCtx());
		assert.equal(r.execCtx, previous);
		assert.equal(r.switchCtx, previous);
		assert.equal(r.switchCtx?.cwd, "/old");
	});

	it("skips session_switch when incoming is stale and there is no live lastCtx", () => {
		const r = resolveSessionStartCtx(null, staleCtx());
		assert.equal(r.execCtx, null);
		assert.equal(r.switchCtx, null);
	});
});

describe("browser command ctx selection", () => {
	it("skips stale execCtx and uses a later live lastCtx", () => {
		const live = { mode: "tui", cwd: "/live" };
		assert.equal(firstLiveExtensionCtx(staleCtx(), live), live);
	});

	it("returns null when lastCmdCtx, execCtx, and lastCtx are all stale", () => {
		assert.equal(firstLiveExtensionCtx(staleCtx(), staleCtx(), staleCtx()), null);
	});
});

describe("pidash bind mismatch reconcile", () => {
	it("restarts already-running pidash-server when health.bind mismatches configured pi_ws_bind", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-bind-mismatch-"));
		const globalFile = path.join(tmpDir, "pi-config-settings.json");
		fs.writeFileSync(globalFile, JSON.stringify({ pidash_enable: true, pi_ws_bind: "0.0.0.0" }), "utf8");
		setGlobalSettingsPath(globalFile);
		clearSettingsCache();

		let running = true;
		const stops: number[] = [];
		const spawns: Array<{ port: number; bind: string }> = [];
		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const pi: any = {
			events: new EventEmitter(),
			on(ev: string, fn: (...args: any[]) => any) {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			registerCommand() {},
			getFlag() { return undefined; },
			getSessionName() { return "BindCheck"; },
			getThinkingLevel() { return "medium"; },
		};

		try {
			registerPidash(pi, {
				port: 19190,
				host: "127.0.0.1",
				probeHealthDetailsFn: async () => ({ running, bind: running ? "127.0.0.1" : null }),
				stopDaemonFn: () => {
					stops.push(Date.now());
					running = false;
				},
				spawnDaemonFn: (port, bind) => {
					spawns.push({ port, bind });
				},
				waitReadyFn: async () => false,
			});
			const ctx: any = {
				cwd: tmpDir,
				mode: "tui",
				hasUI: true,
				sessionManager: { getSessionId: () => "bind-mismatch-sess", getSessionFile: () => "", getEntries: () => [], getLeafId: () => null, getEntryCount: () => 0 },
				ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
			};
			for (const fn of handlers.get("session_start") ?? []) {
				await fn({ reason: "startup" }, ctx);
			}
			const deadline = Date.now() + 3_000;
			while (Date.now() < deadline && spawns.length === 0) {
				await new Promise((r) => setTimeout(r, 15));
			}
			assert.equal(stops.length, 1);
			assert.deepEqual(spawns, [{ port: 19190, bind: "0.0.0.0" }]);
		} finally {
			for (const fn of handlers.get("session_shutdown") ?? []) {
				try { await fn({}, {}); } catch {}
			}
			setGlobalSettingsPath(null);
			clearSettingsCache();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
