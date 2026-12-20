/**
 * Ephemeral in-process `pi-ws-server` helper for COMS Node tests.
 */
import { after, before } from "node:test";
import { createWsHubClient, type WsHubClient, type WsHubRpcHandler } from "../../../extensions/shared/ws-hub-client.js";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";
import { setActiveTestWsHubUrl } from "./isolated-env.js";

export interface FakeHubPeerOptions {
	sessionId: string;
	name: string;
	project?: string;
	cwd?: string;
	purpose?: string;
	provider?: string;
	model?: string;
	pid?: number;
	hostPid?: number | null;
	container?: string | null;
	instanceId?: string | null;
	piSessionId?: string;
	explicit?: boolean;
	busy?: boolean;
	queueDepth?: number;
	contextUsedPct?: number;
	origin?: string | null;
	workload?: { agents: number; tasks: number; crons: number } | null;
	rpcHandlers?: Record<string, WsHubRpcHandler>;
}

export interface TestComsHub {
	readonly server: PiWsServerHandle;
	readonly port: number;
	readonly wsPeerUrl: string;
	readonly httpBaseUrl: string;
	registerPeer(opts: FakeHubPeerOptions): Promise<{ client: WsHubClient; endpoint: string; close: () => void }>;
	stop(): Promise<void>;
}

export async function startTestComsHub(opts: { bind?: string } = {}): Promise<TestComsHub> {
	const server = await startPiWsServer({
		port: 0,
		...(opts.bind ? { bind: opts.bind } : {}),
		lockfilePath: null,
		comsQueuePath: null,
	});
	const wsPeerUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
	const httpBaseUrl = `http://127.0.0.1:${server.port}`;
	const openClients = new Set<WsHubClient>();

	const registerPeer = async (opts: FakeHubPeerOptions) => {
		const project = opts.project ?? "default";
		const cwd = opts.cwd ?? process.cwd();
		const endpoint = `ws-hub://${opts.sessionId}`;
		const client = createWsHubClient({
			url: wsPeerUrl,
			hello: {
				sessionId: opts.sessionId,
				project,
				cwd,
				cname: opts.name,
				...(opts.purpose ? { purpose: opts.purpose } : {}),
				capabilities: ["session", "coms"],
			},
			reconnect: false,
		});
		openClients.add(client);
		for (const [method, handler] of Object.entries(opts.rpcHandlers ?? {})) {
			client.handleRpc("coms", method, handler);
		}
		const welcomed = new Promise<void>((resolve, reject) => {
			const t = setTimeout(() => reject(new Error(`welcome timeout for ${opts.name}`)), 3_000);
			client.onWelcome(() => {
				clearTimeout(t);
				resolve();
			});
		});
		client.connect();
		await welcomed;
		await client.rpc("coms", "register", {
			coms_session_id: opts.sessionId,
			name: opts.name,
			project,
			purpose: opts.purpose ?? "",
			...(opts.provider ? { provider: opts.provider } : {}),
			model: opts.model ?? "test-model",
			color: "#88c0d0",
			pid: opts.pid ?? process.pid,
			endpoint,
			cwd,
			started_at: new Date().toISOString(),
			explicit: opts.explicit === true,
			...(opts.piSessionId ? { pi_session_id: opts.piSessionId } : {}),
			...(opts.origin !== undefined ? { origin: opts.origin } : {}),
			...(opts.container ? { container: opts.container } : {}),
			...(opts.hostPid ? { host_pid: opts.hostPid } : {}),
			...(opts.instanceId ? { instance_id: opts.instanceId } : {}),
			...(opts.busy !== undefined ? { busy: opts.busy } : {}),
			...(opts.queueDepth !== undefined ? { queue_depth: opts.queueDepth } : {}),
			...(opts.contextUsedPct !== undefined ? { context_used_pct: opts.contextUsedPct } : {}),
			...(opts.workload !== undefined ? { workload: opts.workload } : {}),
		});
		const close = () => {
			openClients.delete(client);
			client.close();
		};
		return { client, endpoint, close };
	};

	const stop = async () => {
		for (const c of openClients) {
			try { c.close(); } catch { /* ignore */ }
		}
		openClients.clear();
		await server.stop();
	};

	return { server, port: server.port, wsPeerUrl, httpBaseUrl, registerPeer, stop };
}

/**
 * Register file-scoped `before`/`after` hooks that spin up one ephemeral in-process
 * `pi-ws-server` and point `PI_WS_URL` at it (restoring the prior value on exit).
 */
export function useTestComsHub(opts: { bind?: string } = {}): { getHub: () => TestComsHub } {
	let hub: TestComsHub | null = null;
	let prevWsUrl: string | undefined;
	before(async () => {
		prevWsUrl = process.env.PI_WS_URL;
		hub = await startTestComsHub(opts);
		setActiveTestWsHubUrl(hub.wsPeerUrl);
		process.env.PI_WS_URL = hub.wsPeerUrl;
	});
	after(async () => {
		setActiveTestWsHubUrl(null);
		if (prevWsUrl === undefined) delete process.env.PI_WS_URL;
		else process.env.PI_WS_URL = prevWsUrl;
		await hub?.stop();
		hub = null;
	});
	return {
		getHub: () => {
			if (!hub) throw new Error("useTestComsHub: hub not started yet");
			return hub;
		},
	};
}
