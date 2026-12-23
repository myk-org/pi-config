import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildPidashRemoteHubDisplayUrl } from "../../../extensions/pidash/pidash.ts";

describe("PiDash remote hub display URL", () => {
  it("uses the remote hub host for a ws:// remote URL", () => {
    assert.equal(
      buildPidashRemoteHubDisplayUrl("ws://192.168.10.198:19190/ws/peer"),
      "http://192.168.10.198:19190",
    );
  });

  it("uses https for a wss:// remote URL", () => {
    assert.equal(
      buildPidashRemoteHubDisplayUrl("wss://hub.example:8443/ws/peer"),
      "https://hub.example:8443",
    );
  });

  it("returns null for a malformed remote URL", () => {
    assert.equal(buildPidashRemoteHubDisplayUrl("ftp://hub.example/ws/peer"), null);
    assert.equal(buildPidashRemoteHubDisplayUrl(""), null);
  });
});
