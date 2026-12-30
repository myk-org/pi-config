import assert from "node:assert/strict";
import { test } from "node:test";
import { dropInText, listenerPid, startScript } from "../../../development/remote-servers.mjs";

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
});
