import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildPidashRemoteHubDisplayUrl } from "../../../extensions/pidash/pidash.ts";

describe("PiDash remote hub display URL", () => {
  it("uses the remote hub host with the PiDash port for a ws:// remote URL", () => {
    assert.equal(
      buildPidashRemoteHubDisplayUrl("ws://192.168.10.198:19192/ws/peer", 19190),
      "http://192.168.10.198:19190",
    );
  });

  it("uses https for a wss:// remote URL", () => {
    assert.equal(
      buildPidashRemoteHubDisplayUrl("wss://hub.example:8443/ws/peer", 19190),
      "https://hub.example:19190",
    );
  });

  it("returns null for a malformed remote URL", () => {
    assert.equal(buildPidashRemoteHubDisplayUrl("ftp://hub.example/ws/peer"), null);
    assert.equal(buildPidashRemoteHubDisplayUrl(""), null);
  });
});
