import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { commandOf, jitiOfService, launchdPlist, serviceTarget, systemdUnit, unitPath, variablesTheServiceLacks } from "../../../extensions/shared/user-service.ts";

test("the service uses the addresses the sessions expect", () => {
  assert.deepEqual(serviceTarget("pidash", { pi_ws_bind: "127.0.0.1", pidash_bind: "0.0.0.0", pidash_port: 5000 }), { enabled: true, port: 5000, bind: "0.0.0.0", remoteReadOnly: false });
  assert.deepEqual(serviceTarget("statuspage", { pi_ws_bind: "0.0.0.0", statuspage_enable: false, statuspage_port: 5001 }), { enabled: false, port: 5001, bind: "0.0.0.0", remoteReadOnly: true });
  assert.equal(serviceTarget("hub", { pi_ws_remote_url: "ws://host.example.com:19192/ws/peer" }).enabled, false, "another machine runs the hub");
});

test("paths cannot change the meaning of a systemd unit", () => {
  const unit = systemdUnit("hub", { command: ["/opt/no de", '/a"b$c%d'], searchPath: "/bin:/100%", logFile: "/home/dev/.pi/hub.log" });
  assert.ok(unit.includes('ExecStart="/opt/no de" "/a\\"b$$c%%d" "hub"\n'), unit);
  assert.deepEqual(commandOf(unit), ["/opt/no de", '/a"b$c%d', "hub"]);
  const plist = launchdPlist("hub", { command: ["/a & <b>"], searchPath: "/bin", logFile: "/l" });
  assert.deepEqual(commandOf(plist), ["/a & <b>", "hub"]);
  assert.ok(unit.includes('Environment="PATH=/bin:/100%%"\n'), unit);
});

test("missing variables are named, never shown", () => {
  const names = variablesTheServiceLacks({ GH_TOKEN: "made-up", DISCORD_CATEGORY_ID: "1", HOME: "/home/dev", NO_PROXY: "" }, () => "PATH=/bin\nDISCORD_CATEGORY_ID=1\n");
  assert.deepEqual(names, process.platform === "darwin" ? ["DISCORD_CATEGORY_ID", "GH_TOKEN"] : ["GH_TOKEN"]);
});

test("a server uses the jiti that started its service", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "service-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(jitiOfService("hub", home), undefined, "no service");
  const jiti = path.join(home, "jiti-cli.mjs");
  const file = unitPath("hub", home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = process.platform === "darwin" ? launchdPlist : systemdUnit;
  fs.writeFileSync(file, write("hub", { command: ["/bin/node", jiti, "/pi-service.ts"], searchPath: "/bin", logFile: "/l" }));
  assert.equal(jitiOfService("hub", home), undefined, "gone after an update of Pi");
  fs.writeFileSync(jiti, "");
  assert.equal(jitiOfService("hub", home), jiti);
});
