import {
  resolvePiWsHubTarget,
  type WsHubDiscordBridge,
} from "../../../extensions/pidash/discord-ws-hub.ts";
import type { WsHubClient } from "../../../extensions/shared/ws-hub-client.ts";

export interface MockDiscordWsBridgeOptions {
  clients?: Map<string, any>;
  piEventHooks?: Array<(sessionId: string, event: any) => void>;
  homeDir?: string;
}

/**
 * In-memory `WsHubDiscordBridge` double for Discord bot unit tests.
 * Routes session lookups, events, and commands through the real `wsBridge` path
 * without opening a network socket.
 */
export function createMockDiscordWsBridge(
  opts: MockDiscordWsBridgeOptions = {},
): WsHubDiscordBridge {
  const clients = opts.clients ?? new Map<string, any>();
  const piEventHooks = opts.piEventHooks ?? [];

  const getActiveSessions = (): any[] =>
    Array.from(clients.values())
      .map((c: any) => c?.session)
      .filter((s: any) => s && s.active !== false && s.subagentChild !== true && s.isSubagent !== true);

  return {
    getClient: (sessionId: string) => clients.get(sessionId),
    getMergedClients: () => clients,
    getActiveSessions,
    sendCommand: (sessionId: string, payload: Record<string, unknown>) => {
      const client = clients.get(sessionId);
      if (!client?.ws || client.session?.subagentChild === true) return false;
      try {
        client.ws.send(JSON.stringify({ type: "pidash-command", sessionId, ...payload }));
        return true;
      } catch {
        return false;
      }
    },
    sendPrompt: (
      sessionId: string,
      payload: {
        text: string;
        images?: Array<{ data: string; mimeType: string; filename: string }>;
        delivery?: "steer" | "followUp";
      },
    ) => {
      const client = clients.get(sessionId);
      if (!client?.ws || client.session?.subagentChild === true) return false;
      try {
        const wire: Record<string, unknown> = { type: "prompt", text: payload.text };
        if (payload.images !== undefined) wire.images = payload.images;
        if (payload.delivery === "steer" || payload.delivery === "followUp") wire.delivery = payload.delivery;
        client.ws.send(JSON.stringify(wire));
        return true;
      } catch {
        return false;
      }
    },
    sendUiResponse: (sessionId: string, payload: Record<string, unknown>) => {
      const client = clients.get(sessionId);
      if (!client?.ws) return false;
      try {
        client.ws.send(JSON.stringify({ ...payload, sessionId }));
        return true;
      } catch {
        return false;
      }
    },
    start: () => {},
    stop: () => {},
    isConnected: () => true,
    refreshSessions: async () => getActiveSessions(),
    getTarget: () => resolvePiWsHubTarget({ homeDir: opts.homeDir, env: {} }),
    wsClient: {} as WsHubClient,
    piEventHooks,
  };
}
