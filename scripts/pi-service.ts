/**
 * Started by the optional user service: `pi-service.ts hub`.
 * Reads the settings and turns into the hub, so the service manager watches the hub itself.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findJitiPath } from "../extensions/shared/find-jiti.ts";
import { createLogger } from "../extensions/shared/logger.ts";
import { resolvePackageRoot } from "../extensions/shared/package-root.ts";
import { jitiOfUnit, readServiceEnv, serviceTarget, unitPath } from "../extensions/shared/user-service.ts";
import { JITI_ENV } from "../extensions/shared/web-servers.ts";

const log = createLogger("user-service");

if (process.argv[2] !== "hub") {
  // A service of an older version, until the next Pi session removes it: the hub runs that server now.
  log.info("service_of_older_version", { name: process.argv[2] });
  process.exit(0);
}
const target = serviceTarget();
if (!target.enabled) {
  // A clean end: the service stays off until the setting changes and something starts it again.
  log.info("service_disabled_by_settings");
  process.exit(0);
}

const unit = unitPath();
const jiti = (fs.existsSync(unit) ? jitiOfUnit(fs.readFileSync(unit, "utf8")) : undefined) ?? findJitiPath();
if (!jiti) {
  log.error("service_jiti_missing");
  // The service manager writes this to the log file of the hub.
  process.stderr.write("pi-service: jiti-cli.mjs was not found. Run /pi-service on inside Pi.\n");
  process.exit(1);
}
// A stop with `/pi-ws stop` lasts until the next start, and this is one.
fs.rmSync(path.join(os.homedir(), ".pi", "pi-ws-server.lock.stopped"), { force: true });

const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  ...readServiceEnv(),
  PI_WS_PORT: String(target.port),
  PI_WS_BIND: target.bind,
  [JITI_ENV]: jiti,
};
process.execve!(process.execPath, [process.execPath, jiti, path.join(resolvePackageRoot(import.meta.url), "scripts", "pi-ws-server.ts")], env);
