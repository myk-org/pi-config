import assert from "node:assert/strict";
import { test } from "node:test";
import { systemdUnit } from "../../../extensions/shared/user-service.js";
import { commandOf, dropInText, healthUrl, listenerPid, startScript } from "../../../development/remote-servers.mjs";

test("the drop-in replaces the command of the service and escapes the path for systemd", () => {
  assert.equal(
    dropInText("hub", "/home/dev/50%$x/start.sh"),
    '[Service]\nExecStart=\nExecStart="/bin/sh" "/home/dev/50%%$$x/start.sh" "hub"\n',
  );
});

test("the start script keeps its shell variables and compares with the installed release", () => {
  const script = startScript();
  assert.match(script, /release=\$\(sed .*"\$\{3%\/scripts\/pi-service\.ts\}\/package\.json"\)/);
  assert.match(script, /\[ "\$release" = "\$\(cat "\$here\/release"\)" \]/);
  assert.match(script, /\nexec "\$1" "\$2" "\$3" "\$name"\n$/);
});

test("the listener of a port is read from ss", () => {
  assert.equal(listenerPid('LISTEN 0 511 0.0.0.0:19192 0.0.0.0:* users:(("node-22",pid=4242,fd=21))'), 4242);
  assert.equal(listenerPid(""), 0);
  assert.equal(listenerPid("LISTEN 0 511 0.0.0.0:19192 0.0.0.0:*"), -1, "a program of another user has no visible pid");
});

test("the command of a unit is read back as it was before systemd's escaping", () => {
  const command = ["/opt/no de/bin/node", '/home/dev/50%$x/"jiti".mjs', "/a/scripts/pi-service.ts", "hub"];
  assert.deepEqual(commandOf(systemdUnit("hub", { command: command.slice(0, 3), searchPath: "", logFile: "/l" })), command);
  assert.match(startScript(), /s\/\\\$\\\$\/\\\\\$\/g; s\/`\/\\\\`\/g/, "for a shell, $ and ` stay plain characters");
});

test("the health check uses the loopback address of the family that a server listens on", () => {
  const url = (bind: string) => healthUrl({ port: 1, bind });
  assert.deepEqual(
    ["0.0.0.0", "::", "192.0.2.1", "fd00::1"].map(url),
    ["127.0.0.1", "[::1]", "192.0.2.1", "[fd00::1]"].map((host) => `http://${host}:1/api/health`),
  );
});
