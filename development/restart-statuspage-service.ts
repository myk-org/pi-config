/**
 * Restarts the Status Page through its user service after a deploy. Exit code 0: done, 1: failed, 3: the service does
 * not run it or cannot start it, so the deploy script restarts the server itself.
 */

import { restartThroughService, serviceTarget } from "../extensions/shared/user-service.js";

const result = restartThroughService("statuspage");
if (result === "not-running") process.exit(3);
if (result === "outdated") {
  process.stderr.write("warning: the Status Page service points to files that are gone. Run /pi-service on inside Pi\n");
  process.exit(3);
}
if (result === "disabled") {
  process.stdout.write("   statuspage_enable is off, so the Status Page service was stopped\n");
  process.exit(0);
}
const { port, bind } = serviceTarget("statuspage");
const host = bind === "0.0.0.0" ? "127.0.0.1" : bind === "::" ? "[::1]" : bind.includes(":") ? `[${bind}]` : bind;
const deadline = Date.now() + 15_000;
while (Date.now() < deadline) {
  try {
    const health = await (await fetch(`http://${host}:${port}/api/health`, { signal: AbortSignal.timeout(1_000) })).json();
    if (health.service === "statuspage" && health.status === "ok") {
      process.stdout.write(`   Restarted host statuspage_server.py (pid=${health.pid}) through its service\n`);
      process.exit(0);
    }
  } catch {
    // Not up yet.
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
}
process.stderr.write("error: the Status Page service did not answer within 15s; check ~/.pi/statuspage-server.log\n");
process.exit(1);
