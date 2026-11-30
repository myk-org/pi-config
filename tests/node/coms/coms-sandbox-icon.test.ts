/**
 * Focused single-behavior unit tests for #1547:
 * show sandbox/host runtime icon (🐳 vs 💻) per peer across TUI COMS pool widget
 * (active & stale rows), /coms overlay, formatPeerTable, and plain-text fallback.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";

import {
	isPeerSandboxed,
	peerRuntimeIcon,
	type RegistryRow,
} from "../../../extensions/coms/coms-registry-core.js";
import {
	formatComsPeersPlainText,
	formatPeerTable,
} from "../../../extensions/coms/coms-peers.js";
import { openComsPeersOverlay } from "../../../extensions/coms/coms-peers-ui.js";
import {
	createComsPeerRuntime,
	type ComsPeerRuntime,
	type ComsPeerStopOptions,
} from "../../../extensions/coms/coms-p2p.js";
import { ComsRegistry } from "../../../extensions/coms/coms-registry.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { fakeCommandCtx } from "../helpers/fake-extension-ctx.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const plainTheme: any = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function makeRow(overrides: Partial<RegistryRow> = {}): RegistryRow {
	return {
		project: "proj-a",
		name: "worker",
		pid: 4242,
		cwd: "/repo",
		purpose: "runs tasks",
		endpoint: "/tmp/worker.sock",
		busy: false,
		queueDepth: 0,
		contextUsedPct: 18,
		startedAt: "2026-11-28T00:00:00.000Z",
		heartbeatAt: "2026-11-28T00:00:10.000Z",
		origin: "tool",
		createdBy: "main",
		workload: { agents: 0, tasks: 0, crons: 0 },
		container: null,
		sandbox: null,
		...overrides,
	};
}

describe("peer runtime icon helpers (#1547)", () => {
	it("treats a non-empty container name as Podman sandboxed", () => {
		assert.equal(isPeerSandboxed({ container: "pi-peer-demo-box-12345678" }), true);
		assert.equal(peerRuntimeIcon({ container: "pi-peer-demo-box-12345678" }), "🐳");
	});

	it("treats sandbox podman without container name as Podman sandboxed", () => {
		assert.equal(isPeerSandboxed({ container: null, sandbox: "podman" }), true);
		assert.equal(peerRuntimeIcon({ container: null, sandbox: "podman" }), "🐳");
	});

	it("treats whitespace-only container name as host peer", () => {
		assert.equal(isPeerSandboxed({ container: "   ", sandbox: "off" }), false);
		assert.equal(peerRuntimeIcon({ container: "   ", sandbox: "off" }), "💻");
	});

	it("treats absent container metadata as host peer", () => {
		assert.equal(isPeerSandboxed({}), false);
		assert.equal(peerRuntimeIcon({}), "💻");
	});
});

describe("formatPeerTable runtime icons (#1547)", () => {
	it("shows host icon for native host peers in formatPeerTable", () => {
		const table = formatPeerTable([makeRow({ name: "native-worker", container: null })]);
		assert.match(table, /● native-worker · proj-a \(idle ctx:18% pid:4242 💻\)/);
	});

	it("shows whale icon with container name for Podman peers in formatPeerTable", () => {
		const table = formatPeerTable([
			makeRow({ name: "pod-worker", pid: 0, hostPid: 5150, container: "pi-peer-proj-a-pod-worker-abcdef12" }),
		]);
		assert.match(table, /● pod-worker · proj-a \(idle ctx:18% pid:5150 🐳 pi-peer-proj-a-pod-worker-abcdef12\)/);
	});

	it("shows whale icon for stopped Podman peers in formatComsPeersPlainText", () => {
		const text = formatComsPeersPlainText(
			[],
			[makeRow({ name: "pod-stopped", stopped: true, container: "pi-peer-proj-a-pod-stopped-11223344", sandbox: "podman" })],
		);
		assert.match(text, /○ pod-stopped · proj-a \(stopped 🐳 pi-peer-proj-a-pod-stopped-11223344\)/);
	});

	it("shows host icon for stopped host peers in formatComsPeersPlainText", () => {
		const text = formatComsPeersPlainText(
			[],
			[makeRow({ name: "host-stopped", stopped: true, container: null, sandbox: "off" })],
		);
		assert.match(text, /○ host-stopped · proj-a \(stopped 💻\)/);
	});
});

describe("openComsPeersOverlay runtime icons (#1547)", () => {
	it("shows whale badge for live Podman peer in overlay rowParts", async () => {
		let rightParts: string[] = [];
		await openComsPeersOverlay(fakeCommandCtx({}), {
			listPeers: () => [makeRow({ name: "pod-live", container: "pi-peer-proj-a-pod-live-12345678" })],
			killPeer: () => "",
			killAll: () => "",
			openOverlay: async (_ctx: any, options: any) => {
				const row = options.listSpec.listItems()[0];
				rightParts = options.listSpec.rowParts(row, plainTheme).rightParts;
			},
		});
		assert.ok(rightParts.includes("🐳 pi-peer-proj-a-pod-live-12345678"));
	});

	it("shows host icon for live native peer in overlay rowParts", async () => {
		let rightParts: string[] = [];
		await openComsPeersOverlay(fakeCommandCtx({}), {
			listPeers: () => [makeRow({ name: "host-live", container: null })],
			killPeer: () => "",
			killAll: () => "",
			openOverlay: async (_ctx: any, options: any) => {
				const row = options.listSpec.listItems()[0];
				rightParts = options.listSpec.rowParts(row, plainTheme).rightParts;
			},
		});
		assert.ok(rightParts.includes("💻"));
	});

	it("shows whale badge for stopped Podman peer in overlay rowParts", async () => {
		let rightParts: string[] = [];
		await openComsPeersOverlay(fakeCommandCtx({}), {
			listPeers: () => [],
			listStoppedPeers: () => [
				makeRow({ name: "pod-stopped", stopped: true, container: "pi-peer-proj-a-pod-12345678", sandbox: "podman" }),
			],
			killPeer: () => "",
			killAll: () => "",
			openOverlay: async (_ctx: any, options: any) => {
				const row = options.listSpec.listItems()[0];
				rightParts = options.listSpec.rowParts(row, plainTheme).rightParts;
			},
		});
		assert.ok(rightParts.includes("🐳 pi-peer-proj-a-pod-12345678"));
	});

	it("shows host icon for stopped native peer in overlay rowParts", async () => {
		let rightParts: string[] = [];
		await openComsPeersOverlay(fakeCommandCtx({}), {
			listPeers: () => [],
			listStoppedPeers: () => [
				makeRow({ name: "host-stopped", stopped: true, container: null, sandbox: "off" }),
			],
			killPeer: () => "",
			killAll: () => "",
			openOverlay: async (_ctx: any, options: any) => {
				const row = options.listSpec.listItems()[0];
				rightParts = options.listSpec.rowParts(row, plainTheme).rightParts;
			},
		});
		assert.ok(rightParts.includes("💻"));
	});
});

describe("coms-pool TUI widget runtime icons (#1547)", () => {
	const activePeers: Array<{ shutdown: (opts?: ComsPeerStopOptions) => Promise<void> }> = [];
	const comsEnvRestorers: Array<() => void> = [];

	afterEach(async () => {
		while (activePeers.length > 0) {
			const peer = activePeers.pop()!;
			try { await peer.shutdown(); } catch { /* ignore */ }
		}
		for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
		resetSessionBridge({ all: true });
		delete (globalThis as any).__piConfigSessionId;
	});

	async function bootViewerWithSeededPeers(
		peers: Array<{ sid: string; name: string; container?: string; purpose: string }>,
	) {
		const workspace = makeTempDir("coms-pool-icon-1547-");
		const comsDir = join(workspace, "coms");
		mkdirSync(join(workspace, ".pi"), { recursive: true });
		writeFileSync(
			join(workspace, ".pi", "pi-config-settings.json"),
			JSON.stringify({ coms_dir: comsDir, widgets_default_mode: "expanded" }),
		);
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));

		const reg = new ComsRegistry(comsDir);
		for (const p of peers) {
			reg.writeEntryAtomic(
				{
					coms_session_id: p.sid,
					name: p.name,
					purpose: p.purpose,
					model: "claude-sonnet",
					color: "#36F9F6",
					pid: p.container ? 0 : process.pid,
					endpoint: join(comsDir, "sockets", `${p.sid}.sock`),
					cwd: workspace,
					started_at: new Date().toISOString(),
					explicit: false,
					version: 1,
					context_used_pct: 25,
					queue_depth: 0,
					busy: false,
					...(p.container ? { container: p.container } : {}),
				},
				"p1547",
			);
		}

		let widgetFactory: any = null;
		const flags: Record<string, any> = { cname: "viewer", project: "p1547" };
		const pi: any = {
			registerFlag() {},
			getFlag(name: string) { return flags[name]; },
			registerTool() {},
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			getAllTools() { return []; },
			on() {},
			sendMessage() {},
			appendEntry() {},
			getActiveTools() { return []; },
			setActiveTools() {},
			events: {
				emit() {},
				on() { return () => {}; },
			},
		};
		const runtime: ComsPeerRuntime = createComsPeerRuntime(pi, {
			deferred: true,
			comsDir,
			sessionId: "sess-viewer-1547",
			allowSubagentChild: true,
		});
		const ctx: any = {
			cwd: workspace,
			mode: "tui",
			hasUI: true,
			model: { id: "test-model" },
			isIdle: () => true,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: (id: string, factory: any) => {
					if (id === "coms-pool") widgetFactory = factory;
				},
				setTheme: () => ({ success: true }),
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-viewer-1547",
				getEntries: () => [],
				getBranch: () => [],
			},
		};
		const self = await runtime.start(ctx, { origin: "tool" });
		assert.ok(self, "viewer must start");
		activePeers.push({ shutdown: (opts) => runtime.stop(opts) });
		assert.ok(typeof widgetFactory === "function", "coms-pool widget factory must be installed");
		return { runtime, widgetFactory, reg, workspace, comsDir };
	}

	it("renders whale icon on active sandboxed peer row in coms-pool widget", async () => {
		const { widgetFactory } = await bootViewerWithSeededPeers([
			{ sid: "sid-pod", name: "pod-peer", container: "pi-peer-p1547-pod-peer-12345678", purpose: "sandbox work" },
		]);
		const lines: string[] = widgetFactory(null, plainTheme).render(120);
		const rowLine = lines.find((l) => l.includes("pod-peer"));
		assert.ok(rowLine, "expected pod-peer row");
		assert.match(stripAnsi(rowLine), /● 🐳 pod-peer/);
	});

	it("renders host icon on active native peer row in coms-pool widget", async () => {
		const { widgetFactory } = await bootViewerWithSeededPeers([
			{ sid: "sid-host", name: "host-peer", purpose: "native work" },
		]);
		const lines: string[] = widgetFactory(null, plainTheme).render(120);
		const rowLine = lines.find((l) => l.includes("host-peer"));
		assert.ok(rowLine, "expected host-peer row");
		assert.match(stripAnsi(rowLine), /● 💻 host-peer/);
	});

	it("preserves whale icon on stale sandboxed peer row in coms-pool widget", async () => {
		const { runtime, widgetFactory } = await bootViewerWithSeededPeers([
			{ sid: "sid-pod-stale", name: "pod-stale", container: "pi-peer-p1547-pod-stale-12345678", purpose: "sandbox work" },
		]);
		const card = runtime.getPeerCards().find((c) => c.name === "pod-stale");
		assert.ok(card);
		card.staleCount = 3;
		const lines: string[] = widgetFactory(null, plainTheme).render(120);
		const rowLine = lines.find((l) => l.includes("pod-stale"));
		assert.ok(rowLine, "expected stale pod-stale row");
		assert.match(rowLine, /✗ 🐳 pod-stale/);
	});

	it("preserves host icon on stale native peer row in coms-pool widget", async () => {
		const { runtime, widgetFactory } = await bootViewerWithSeededPeers([
			{ sid: "sid-host-stale", name: "host-stale", purpose: "native work" },
		]);
		const card = runtime.getPeerCards().find((c) => c.name === "host-stale");
		assert.ok(card);
		card.staleCount = 3;
		const lines: string[] = widgetFactory(null, plainTheme).render(120);
		const rowLine = lines.find((l) => l.includes("host-stale"));
		assert.ok(rowLine, "expected stale host-stale row");
		assert.match(rowLine, /✗ 💻 host-stale/);
	});

	it("aligns peer name column width identically for whale vs host icon rows", async () => {
		const { widgetFactory } = await bootViewerWithSeededPeers([
			{ sid: "sid-a", name: "alpha", container: "pi-peer-p1547-alpha-12345678", purpose: "podman" },
			{ sid: "sid-b", name: "beta", purpose: "host" },
		]);
		const lines: string[] = widgetFactory(null, plainTheme).render(120);
		const podLine = lines.find((l) => l.includes("alpha")) ?? "";
		const hostLine = lines.find((l) => l.includes("beta")) ?? "";
		const podPrefixWidth = visibleWidth(podLine.slice(0, podLine.indexOf("alpha")));
		const hostPrefixWidth = visibleWidth(hostLine.slice(0, hostLine.indexOf("beta")));
		assert.equal(podPrefixWidth, hostPrefixWidth);
	});

	it("clears sandbox icon when a refreshed registry entry omits container for the same session ID", async () => {
		const { runtime, widgetFactory, reg, workspace, comsDir } = await bootViewerWithSeededPeers([
			{ sid: "sid-reload", name: "reload-peer", container: "pi-peer-p1547-reload-12345678", purpose: "initially podman" },
		]);
		const beforeLine = widgetFactory(null, plainTheme).render(120).find((l: string) => l.includes("reload-peer")) ?? "";
		assert.match(stripAnsi(beforeLine), /● 🐳 reload-peer/);

		reg.writeEntryAtomic(
			{
				coms_session_id: "sid-reload",
				name: "reload-peer",
				purpose: "reloaded on host",
				model: "claude-sonnet",
				color: "#36F9F6",
				pid: process.pid,
				endpoint: join(comsDir, "sockets", "sid-reload.sock"),
				cwd: workspace,
				started_at: new Date().toISOString(),
				explicit: false,
				version: 1,
				context_used_pct: 30,
				queue_depth: 0,
				busy: false,
			},
			"p1547",
		);

		const deadline = Date.now() + 3000;
		while (Date.now() < deadline) {
			const card = runtime.getPeerCards().find((c) => c.name === "reload-peer");
			if (card && card.container === null) break;
			await new Promise((r) => setTimeout(r, 25));
		}

		const card = runtime.getPeerCards().find((c) => c.name === "reload-peer");
		assert.equal(card?.container, null);
		const afterLine = widgetFactory(null, plainTheme).render(120).find((l: string) => l.includes("reload-peer")) ?? "";
		assert.match(stripAnsi(afterLine), /● 💻 reload-peer/);
		assert.equal(afterLine.includes("🐳"), false);
	});
});
