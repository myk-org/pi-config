/** PiDash, PiDiff and the Status Page: the hub runs them (`scripts/ws-hub/web-servers.ts`), a session only asks it. */

import * as http from "node:http";
import * as https from "node:https";
import { resolveWsHubConnection, type WsHubConnectionTarget } from "./ws-hub-client.js";

export type WebServerName = "pidash" | "pidiff" | "statuspage";
export type WebServerAction = "start" | "stop" | "restart";

/** `logFile` is relative to `~/.pi`. */
export const WEB_SERVERS: ReadonlyArray<{ name: WebServerName; title: string; logFile: string }> = [
  { name: "pidash", title: "PiDash", logFile: "pidash-server.log" },
  { name: "pidiff", title: "PiDiff", logFile: "pidiff-server.log" },
  { name: "statuspage", title: "Status Page", logFile: "statuspage-server.log" },
];

export type WebServerStates = Record<WebServerName, { state: "running" | "stopped" | "restarting"; port: number; pid: number | null }>;

export const WEB_SERVERS_PATH = "/api/servers";
/** The hub cannot search for jiti: in an npm install it is only inside Pi. Whoever starts the hub passes the path on. */
export const JITI_ENV = "PI_CONFIG_JITI";

/** The hub stops a server before it starts it again. */
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * Asks the hub this session uses, on this machine or on another. `remember: false` is for a changed setting: it neither turns on what the user has
 * turned off nor keeps a server off. Returns the reason when it did not work.
 */
export function askHubForServer(
  name: WebServerName,
  action: WebServerAction,
  { remember = true, hub = resolveWsHubConnection(), request }: { remember?: boolean; hub?: Pick<WsHubConnectionTarget, "httpBaseUrl" | "token"> | null; request?: typeof http.request } = {},
): Promise<string | null> {
  if (!hub) return Promise.resolve("the hub does not run, use /pi-ws start");
  const send = request ?? (hub.httpBaseUrl.startsWith("https:") ? https.request : http.request);
  return new Promise((resolve) => {
    const req = send(
      `${hub.httpBaseUrl}${WEB_SERVERS_PATH}`,
      { method: "POST", headers: { "Content-Type": "application/json", ...(hub.token ? { Authorization: `Bearer ${hub.token}` } : {}) }, timeout: REQUEST_TIMEOUT_MS, agent: false },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 4096) body += chunk;
        });
        res.on("error", (error) => resolve(error.message));
        res.on("end", () => {
          if (res.statusCode === 200) return resolve(null);
          // A hub from before the update does not know the route.
          if (res.statusCode === 404) return resolve("the hub still runs an older version, use /pi-ws restart");
          try {
            resolve(String(JSON.parse(body).error));
          } catch {
            resolve(`the hub answered ${res.statusCode}`);
          }
        });
      },
    );
    req.on("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ECONNREFUSED" ? "the hub does not run, use /pi-ws start" : error.message));
    req.on("timeout", () => req.destroy(new Error("the hub did not answer in time")));
    req.end(JSON.stringify({ name, action, remember }));
  });
}
