/**
 * Unit tests for #1509: count peers running async subagents (workload.agents > 0)
 * as busy across UI/table/overlay/PiDash surfaces while keeping raw turn-active
 * `busy` false in the registry for inbound delivery.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isPeerBusy, type RegistryRow } from "../../../extensions/coms/coms-registry-core.js";
import { fetchWsHubComsPeers, wsHubPeersToRegistryRows } from "../../../extensions/coms/coms-registry.js";
import { formatPeerDetailLines, formatPeerTable } from "../../../extensions/coms/coms-peers.js";
import { buildPeerInfoRow } from "../../../extensions/coms/coms-drilldown.js";
import { openComsPeersOverlay } from "../../../extensions/coms/coms-peers-ui.js";
import { buildComsPeersPayload, buildPidashComsPeersPayload } from "../../../extensions/coms/coms-shared.js";
import { createComsPeerRuntime, type ComsPeerRuntime, type ComsPeerStopOptions } from "../../../extensions/coms/coms-p2p.js";
import { publishTaskStore, publishWorkloadSources, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { startPiWsServer } from "../../../scripts/pi-ws-server.ts";
import { setActiveTestWsHubUrl, withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { fakeCommandCtx } from "../helpers/fake-extension-ctx.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

const { getHub } = useTestComsHub();

function makeRow(overrides: Partial<RegistryRow> = {}): RegistryRow {
	return {
		project: "proj-a", name: "worker-1", pid: 4242, cwd: "/repo", purpose: "runs tasks",
		endpoint: "/tmp/worker-1.sock", busy: false, queueDepth: 0, contextUsedPct: 18,
		startedAt: "2026-11-28T09:00:00.000Z", heartbeatAt: "2026-11-28T09:05:00.000Z",
		origin: "user", createdBy: null, workload: { agents: 0, tasks: 0, crons: 0 },
		...overrides,
	};
}

const plainTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

describe("isPeerBusy & TUI/overlay/PiDash busy-agent projections (#1509)", () => {
	it("treats busy=true or positive finite workload.agents as busy across helper, formatters, overlay, and PiDash", async () => {
		assert.equal(isPeerBusy({ busy: false, workload: { agents: 1 } }), true);
		assert.equal(isPeerBusy({ busy: true, workload: { agents: 0 } }), true);
		assert.equal(isPeerBusy({ busy: false, workload: { agents: 0, tasks: 3, crons: 2 } }), false);
		assert.equal(isPeerBusy({ busy: false, workload: null }), false);
		assert.equal(isPeerBusy({ busy: false, workload: { agents: -1 } }), false);
		assert.equal(isPeerBusy({ busy: false, workload: { agents: Number.NaN } }), false);

		const busyRow = makeRow({ name: "runner", busy: false, workload: { agents: 1, tasks: 0, crons: 0 } });
		const idleRow = makeRow({ name: "planner", busy: false, workload: { agents: 0, tasks: 3, crons: 0 } });
		const table = formatPeerTable([busyRow, idleRow]);
		assert.match(table, /^2 peer\(s\) \(1 busy\):/);
		assert.match(table, /runner .*busy/);
		assert.match(table, /planner .*idle/);
		assert.match(formatPeerDetailLines(busyRow).join("\n"), /state\s+busy/);
		assert.match(new Map(buildPeerInfoRow(busyRow).items[0].detail).get("State") ?? "", /^busy/);

		let title = "", busyGlyph = "", idleGlyph = "";
		await openComsPeersOverlay(fakeCommandCtx({}), {
			listPeers: () => [busyRow, idleRow], killPeer: () => "", killAll: () => "",
			openOverlay: async (_c: any, o: any) => {
				const rows = o.listSpec.listItems();
				title = o.listSpec.borderTitle(rows);
				busyGlyph = o.listSpec.rowParts(rows[0], plainTheme).glyph;
				idleGlyph = o.listSpec.rowParts(rows[1], plainTheme).glyph;
			},
		});
		assert.match(title, /1 busy \/ 2/);
		assert.equal(busyGlyph, "◆");
		assert.equal(idleGlyph, "●");

		const pidash = buildPidashComsPeersPayload({
			rows: [{ project: "proj-a", name: "runner", cwd: "/repo", purpose: "w", model: "m", endpoint: "/tmp/a.sock", busy: false, queueDepth: 0, contextUsedPct: 22, workload: { agents: 1, tasks: 0, crons: 0 } }],
			cards: [], supervisedKeys: new Set(), self: null, scope: "all", ownProject: "proj-a",
		});
		assert.equal(pidash.peers[0]?.busy, true);
		assert.equal(buildComsPeersPayload([{ name: "p", purpose: "p", model: "m", color: "#fff", busy: false, workload: { agents: 0, tasks: 3, crons: 0 }, staleCount: 0 }], null).peers[0]?.busy, false);
	});
});

describe("createComsPeerRuntime live busy-agent rendering (#1509)", () => {
	const activePeers: Array<{ shutdown: () => Promise<void> }> = [];
	const comsEnvRestorers: Array<() => void> = [];

	afterEach(async () => {
		while (activePeers.length > 0) { try { await activePeers.pop()!.shutdown(); } catch { /* ignore */ } }
		for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
		resetSessionBridge({ all: true });
		delete (globalThis as any).__piConfigSessionId;
	});

	async function bootPeer(opts: { name: string; sessionId: string; project: string; cwd: string; comsDir: string; hasUI?: boolean; onWidget?: (id: string, factory: any) => void; env?: Record<string, string> }) {
		comsEnvRestorers.push(withIsolatedComsEnv(opts.comsDir));
		const prevEntries: Array<[string, string | undefined]> = [];
		for (const [k, v] of Object.entries(opts.env ?? {})) {
			prevEntries.push([k, process.env[k]]);
			process.env[k] = v;
		}
		if (prevEntries.length > 0) {
			comsEnvRestorers.push(() => {
				for (const [k, prev] of prevEntries.reverse()) {
					if (prev === undefined) delete process.env[k];
					else process.env[k] = prev;
				}
			});
		}
		const tools = new Map<string, any>(), handlers = new Map<string, Function>();
		const flags: Record<string, any> = { cname: opts.name, project: opts.project };
		const pi: any = {
			registerFlag() {}, getFlag: (n: string) => flags[n], registerTool: (t: any) => tools.set(t.name, t),
			registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
			getAllTools: () => [...tools.values()], getActiveTools: () => [...tools.keys()], setActiveTools() {},
			on: (n: string, fn: Function) => handlers.set(n, fn), sendMessage() {}, appendEntry() {},
			events: { emit() {}, on: () => () => {} },
		};
		const runtime: ComsPeerRuntime = createComsPeerRuntime(pi, { deferred: true, comsDir: opts.comsDir, sessionId: opts.sessionId, allowSubagentChild: true, registerSignalHandlers: false });
		let idle = true;
		const ctx: any = {
			cwd: opts.cwd, mode: "tui", hasUI: opts.hasUI ?? false, model: { id: "m" }, isIdle: () => idle,
			ui: { notify() {}, setStatus() {}, setWidget: (id: string, f: any) => opts.onWidget?.(id, f), setTheme: () => ({ success: true }), setTitle() {} },
			sessionManager: { getSessionId: () => opts.sessionId, getEntries: () => [], getBranch: () => [] },
		};
		const self = await runtime.start(ctx, { origin: "tool" });
		assert.ok(self);
		const shutdown = async (o?: ComsPeerStopOptions) => { await runtime.stop(o); };
		activePeers.push({ shutdown });
		return {
			self, tools,
			completeTurn: async () => { idle = false; await handlers.get("agent_start")?.({}, ctx); idle = true; await handlers.get("agent_end")?.({ messages: [] }, ctx); },
		};
	}

	it("keeps raw registry busy=false while reporting async-agent peers busy in coms_peers and collapsed widget", async () => {
		const workspace = makeTempDir("coms-busy-1509-");
		const comsDir = join(workspace, "coms");
		mkdirSync(join(workspace, ".pi"), { recursive: true });
		writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir, widgets_default_mode: "collapsed" }));

		publishTaskStore(() => ({ list: () => [] }), "sess-busy-w");
		publishWorkloadSources({ agents: () => [{ id: "a1", agent: "ts-expert", name: "build", task: "fix", status: "running", startedAt: Date.now() }], crons: () => [] }, "sess-busy-w");
		publishTaskStore(() => ({ list: () => [] }), "sess-idle-w");
		publishWorkloadSources({ agents: () => [], crons: () => [] }, "sess-idle-w");

		const busyWorker = await bootPeer({ name: "async-worker", sessionId: "sess-busy-w", project: "p1509", cwd: workspace, comsDir });
		await busyWorker.completeTurn();
		await bootPeer({ name: "idle-worker", sessionId: "sess-idle-w", project: "p1509", cwd: workspace, comsDir });

		// Raw protocol busy stays false so inbound COMS messages can still deliver
		const entries = (await fetchWsHubComsPeers({ wsHubUrl: getHub().wsPeerUrl, project: "p1509" })) ?? [];
		const rawEntry = entries.find((e) => e.coms_session_id === busyWorker.self.sessionId)!;
		assert.equal(rawEntry.busy, false);
		assert.equal(rawEntry.workload?.agents, 1);

		let widgetFactory: any = null;
		await bootPeer({ name: "viewer", sessionId: "sess-viewer", project: "p1509", cwd: workspace, comsDir, hasUI: true, onWidget: (id, f) => { if (id === "coms-pool") widgetFactory = f; } });

		const rows = wsHubPeersToRegistryRows((await fetchWsHubComsPeers({ wsHubUrl: getHub().wsPeerUrl, project: "p1509" })) ?? []).filter((r) => r.name !== "viewer");
		const table = formatPeerTable(rows);
		assert.match(table, /^2 peer\(s\) \(1 busy\):/);
		assert.equal(isPeerBusy(rows.find((r) => r.name === "async-worker")!), true);
		assert.equal(isPeerBusy(rows.find((r) => r.name === "idle-worker")!), false);
		assert.match((widgetFactory(null, plainTheme).render(120) as string[])[0] ?? "", /2 peers \[2 local, 0 remote\] \(1 busy\)/);
	});

	it("renders busy without the gear icon for a busy peer in the expanded coms-pool widget", async () => {
		const workspace = makeTempDir("coms-busy-2056-");
		const comsDir = join(workspace, "coms");
		mkdirSync(join(workspace, ".pi"), { recursive: true });
		writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir, widgets_default_mode: "expanded" }));

		publishTaskStore(() => ({ list: () => [] }), "sess-alpha-2056");
		publishWorkloadSources({ agents: () => [{ id: "a1", agent: "ts-expert", name: "build", task: "fix", status: "running", startedAt: Date.now() }], crons: () => [] }, "sess-alpha-2056");

		const alphaWorker = await bootPeer({ name: "alpha-worker", sessionId: "sess-alpha-2056", project: "p2056", cwd: workspace, comsDir });
		await alphaWorker.completeTurn();

		let widgetFactory: any = null;
		await bootPeer({
			name: "viewer",
			sessionId: "sess-viewer-2056",
			project: "p2056",
			cwd: workspace,
			comsDir,
			hasUI: true,
			onWidget: (id, f) => { if (id === "coms-pool") widgetFactory = f; },
		});

		assert.ok(widgetFactory, "expected coms-pool widget factory to be installed");
		const lines = widgetFactory(null, plainTheme).render(140) as string[];
		const peerLine = lines.find((l) => l.includes("alpha-worker")) ?? "";
		assert.ok(peerLine.length > 0, "expected alpha-worker row in expanded coms-pool widget");
		assert.match(peerLine, /\bbusy\b/);
		assert.equal(peerLine.includes("⚙"), false, `busy peer row must not contain gear icon: ${peerLine}`);
	});

	it("renders [remote · <machine>] badge next to remote peers in TUI coms-pool widget", async () => {
		const root = makeTempDir("coms-remote-widget-");
		const comsDir = join(root, "coms");
		const workspace = join(root, "ws");
		mkdirSync(comsDir, { recursive: true });
		mkdirSync(workspace, { recursive: true });

		// Start an isolated hub with remote machines enabled and `mediaserver` registered so the full
		// `/ws/peer` remote token -> coms.register -> mapHubPeerToRegistryEntry -> renderPool pipeline runs live.
		const remoteHub = await startPiWsServer({
			port: 0,
			lockfilePath: null,
			comsQueuePath: null,
			machinesOptions: {
				isEnabled: () => true,
				loadMachines: () => [
					{
						alias: "mediaserver",
						host: "127.0.0.1",
						port: 22,
						user: "worker",
						backend: "podman",
						maxPeers: 4,
						enabled: true,
						tokenHash: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
						createdAt: "2026-01-01T00:00:00.000Z",
					},
				],
			},
		});
		const remoteHubWsUrl = `ws://127.0.0.1:${remoteHub.port}/ws/peer`;
		setActiveTestWsHubUrl(remoteHubWsUrl);
		try {
			const remoteTok = remoteHub.tokenStore.mint({
				role: "peer",
				label: "remote-rex:mediaserver:fix-1949-afk@p1958",
				remote: true,
				machine: "mediaserver",
			});
			await bootPeer({
				name: "fix-1949-afk",
				sessionId: "sess-remote-1958",
				project: "p1958",
				cwd: workspace,
				comsDir,
				env: {
					PI_WS_TOKEN: remoteTok.token,
					PI_COMS_CONTAINER_NAME: "pi-peer-p1958-fix-1949-afk-deadbeef",
				},
			});
			await bootPeer({ name: "local-peer", sessionId: "sess-local-1958", project: "p1958", cwd: workspace, comsDir });

			let widgetFactory: any = null;
			await bootPeer({
				name: "viewer",
				sessionId: "sess-viewer-1958",
				project: "p1958",
				cwd: workspace,
				comsDir,
				hasUI: true,
				onWidget: (id, f) => { if (id === "coms-pool") widgetFactory = f; },
			});

			assert.ok(widgetFactory, "expected coms-pool widget factory to be installed");
			const lines = widgetFactory(null, plainTheme).render(140) as string[];
			assert.match(lines[0] ?? "", /\[2 peers\] \[1 local, 1 remote\]/);
			const remoteLine = lines.find((l) => l.includes("fix-1949-afk")) ?? "";
			const localLine = lines.find((l) => l.includes("local-peer")) ?? "";
			assert.match(remoteLine, /fix-1949-afk\s+\[remote · mediaserver\]/);
			assert.ok(remoteLine.includes("🐳"), `expected Podman icon on remote Podman peer line: ${remoteLine}`);
			assert.ok(localLine.includes("local-peer"));
			assert.equal(localLine.includes("[remote"), false, `local peer must not display remote badge: ${localLine}`);
		} finally {
			while (activePeers.length > 0) { try { await activePeers.pop()!.shutdown(); } catch { /* ignore */ } }
			setActiveTestWsHubUrl(getHub().wsPeerUrl);
			await remoteHub.stop();
		}
	});
});
