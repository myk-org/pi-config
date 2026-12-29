/**
 * Started by the optional user service: `pi-service.ts hub|pidash|pidiff|statuspage`.
 * Reads the settings and turns into that server, so the service manager watches the server itself.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { ensureUiBuilt } from "../extensions/shared/daemon-health.ts";
import { findJitiPath } from "../extensions/shared/find-jiti.ts";
import { createLogger } from "../extensions/shared/logger.ts";
import { resolvePackageRoot } from "../extensions/shared/package-root.ts";
import { jitiOfUnit, readServiceEnv, SERVICES, serviceTarget, type ServiceName, unitPath } from "../extensions/shared/user-service.ts";

const log = createLogger("user-service");

const name = process.argv[2] as ServiceName;
if (!SERVICES.some((service) => service.name === name)) {
  log.error("service_unknown", { name });
  process.exit(2);
}
const target = serviceTarget(name);
if (!target.enabled) {
  // A clean end: the service stays off until the setting changes and something starts it again.
  log.info("service_disabled_by_settings", { name });
  process.exit(0);
}

// A stop with `/pi-ws stop` or `/pidash stop` lasts until the next start, and this is one.
for (const marker of name === "hub" ? ["pi-ws-server.lock.stopped"] : [`run/${name}.stopped`]) fs.rmSync(path.join(os.homedir(), ".pi", marker), { force: true });

const root = resolvePackageRoot(import.meta.url);
const env: Record<string, string> = { ...(process.env as Record<string, string>), ...readServiceEnv() };
const hub = serviceTarget("hub");
Object.assign(env, { PI_WS_PORT: String(hub.port), PI_WS_BIND: hub.bind });
let args: string[];
if (name === "statuspage") {
  env.PI_STATUSPAGE_BIND = target.bind;
  args = [
    "/usr/bin/env", "python3", path.join(root, "scripts", "statuspage", "statuspage_server.py"),
    "--hub", "--port", String(target.port), "--bind", target.bind,
    "--lockfile", path.join(os.homedir(), ".pi", "statuspage-server.lock"),
    ...(target.remoteReadOnly ? ["--remote-read-only"] : []),
  ];
} else {
  const unit = unitPath(name);
  const jiti = (fs.existsSync(unit) ? jitiOfUnit(fs.readFileSync(unit, "utf8")) : undefined) ?? findJitiPath();
  if (!jiti) {
    log.error("service_jiti_missing", { name });
    // The service manager writes this to the server's own log file.
    process.stderr.write(`pi-service ${name}: jiti-cli.mjs was not found. Run /pi-service on inside Pi.\n`);
    process.exit(1);
  }
  if (name !== "hub") {
    const prefix = `PI_${name.toUpperCase()}`;
    Object.assign(env, { [`${prefix}_PORT`]: String(target.port), [`${prefix}_BIND`]: target.bind });
    ensureUiBuilt(pathToFileURL(path.join(root, "extensions", name, `${name}.ts`)).href, `${name}-ui`, (message) => log.info(message));
  }
  args = [process.execPath, jiti, path.join(root, "scripts", name === "hub" ? "pi-ws-server.ts" : `${name}-server.ts`)];
}
process.execve!(args[0], args, env);
