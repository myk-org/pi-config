/**
 * Helpers of the daemons that their server scripts use too. No import of a package that only Pi brings: a server
 * runs without Pi, and an install has no `typebox` or `@earendil-works/*` of its own.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { buildUiDist } from "../../scripts/serve-ui.ts";
import { resolvePackageRoot } from "./package-root.js";

export const HEALTH_CHECK_TIMEOUT_MS = 2000;

/** Statuses that mean "a daemon is listening here".
 *
 *  `degraded` is one of them: the server bound its port but a startup hook failed (the Discord bot
 *  could not be created). Treating it as "not running" made callers spawn a SECOND daemon, which
 *  then lost the occupied port and waited on a health check that never passed. */
export const DAEMON_UP_STATUSES = new Set(["ok", "degraded"]);

/** Parse a /api/health body into the daemon's state. */
export function parseHealth(body: string): { running: boolean; degraded: boolean; startupError: string | null } {
  try {
    const data = JSON.parse(body);
    const status = typeof data?.status === "string" ? data.status : "";
    const startupError = typeof data?.startupError === "string" ? data.startupError : null;
    return { running: DAEMON_UP_STATUSES.has(status), degraded: status === "degraded" || Boolean(startupError), startupError };
  } catch {
    return { running: false, degraded: false, startupError: null };
  }
}

export function checkHealth(
  port: number,
  host = "127.0.0.1",
  unrefSocket = false,
  secure = false,
): Promise<boolean> {
  return new Promise((resolve) => {
    const transport = secure ? https : http;
    const req = transport.request(
      { hostname: host, port, path: "/api/health", timeout: HEALTH_CHECK_TIMEOUT_MS },
      (res) => {
        let body = "";
        res.on("data", (d) => { body += d; });
        res.on("end", () => resolve(parseHealth(body).running));
      },
    );
    if (unrefSocket) {
      req.on("socket", (sock) => sock.unref());
    }
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.end();
  });
}

export function resolveUiSourceDir(callerUrl: string, uiDirName: string): string {
  const callerDir = path.dirname(fileURLToPath(callerUrl));
  const sibling = path.resolve(callerDir, uiDirName);
  if (fs.existsSync(sibling)) return sibling;
  const parentName = path.basename(path.dirname(callerDir));
  const grandParentName = path.basename(path.dirname(path.dirname(callerDir)));
  if (parentName === "extensions-dist" || grandParentName === "extensions-dist") {
    return path.resolve(resolvePackageRoot(callerUrl), "extensions", path.basename(callerDir), uiDirName);
  }
  return sibling;
}

export function ensureUiBuilt(callerUrl: string, uiDirName: string, onLog: (msg: string) => void): void {
  const uiDir = resolveUiSourceDir(callerUrl, uiDirName);
  if (fs.existsSync(path.join(uiDir, "dist"))) return;
  buildUiDist(uiDir, uiDirName, onLog);
}
