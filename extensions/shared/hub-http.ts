/** Plain HTTP questions to a remote hub (`pi_ws_remote_url`): where the web pages of its machine are. */

import { lookup } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";

export interface RemoteHubHttpTarget {
  host: string;
  port: number;
  secure: boolean;
}

const HUB_HEALTH_TIMEOUT_MS = 2_000;
const MAX_BODY_CHARS = 16_384;

/** Resolve the hub's HTTP endpoint (host/port/protocol) from `pi_ws_remote_url`. */
export function resolveRemoteHubHttpTarget(remoteHubUrl: string): RemoteHubHttpTarget | null {
  const raw = String(remoteHubUrl || "").trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (!["ws:", "wss:", "http:", "https:"].includes(parsed.protocol)) return null;
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (!host) return null;
    const secure = parsed.protocol === "wss:" || parsed.protocol === "https:";
    const port = parsed.port ? Number(parsed.port) : secure ? 443 : 80;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port, secure };
  } catch {
    return null;
  }
}

const knownAddresses = new Map<string, string>();

/** What `resolveHubAddress` found last, else the name itself. */
export const knownHubAddress = (host: string): string => knownAddresses.get(host) ?? host;

/** The IP address of the hub's machine: against DNS rebinding, its pages refuse other host names. */
export async function resolveHubAddress(host: string, find: typeof lookup = lookup): Promise<string> {
  if (net.isIP(host)) return host;
  // First IPv4: a server that listens on `0.0.0.0` has nothing else.
  for (const family of [4, 6]) {
    try {
      const { address } = await find(host, { family });
      knownAddresses.set(host, address);
      return address;
    } catch {}
  }
  return knownHubAddress(host);
}

/** The port of another server on the hub's machine, as the hub reports it. The local setting can differ from it. */
export function fetchHubPort(
  key: "statuspagePort" | "pidiffPort",
  { host, port, secure }: RemoteHubHttpTarget,
  timeoutMs = HUB_HEALTH_TIMEOUT_MS,
): Promise<number | null> {
  return new Promise((resolve) => {
    const req = (secure ? https : http).get({ hostname: host, port, path: "/api/health", timeout: timeoutMs, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        if (body.length < MAX_BODY_CHARS) body += chunk;
      });
      res.on("error", () => resolve(null));
      res.on("end", () => {
        try {
          const found = Number(res.statusCode === 200 ? JSON.parse(body)?.[key] : NaN);
          resolve(Number.isInteger(found) && found > 0 && found <= 65535 ? found : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
  });
}
