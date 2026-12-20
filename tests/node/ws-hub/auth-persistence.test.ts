/**
 * Persistence tests for `scripts/ws-hub/auth.ts` (`createTokenStore({ storePath })`).
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createTokenStore } from "../../../scripts/ws-hub/auth.ts";
import { makeTempDir } from "../helpers/temp-dirs.ts";

describe("WsHubTokenStore persistence", () => {
  it("persists minted SHA-256 digests so tokens survive a fresh store restart", () => {
    const dir = makeTempDir("ws-auth-persist-");
    const storePath = path.join(dir, "state", "tokens.json");

    const store1 = createTokenStore({ storePath });
    const minted = store1.mint({ role: "peer", label: "podman:w1", sessionId: "sess-1" });

    const store2 = createTokenStore({ storePath });
    const verified = store2.verify(minted.token, "peer");
    assert.ok(verified);
    assert.equal(verified.tokenId, minted.tokenId);
    assert.equal(verified.role, "peer");
    assert.equal(verified.label, "podman:w1");
    assert.equal(verified.sessionId, "sess-1");
    assert.equal(store2.verify(minted.token, "client"), null);
  });

  it("writes the persisted token file with owner-only permissions", () => {
    const dir = makeTempDir("ws-auth-perms-");
    const storePath = path.join(dir, "nested", "tokens.json");

    const store = createTokenStore({ storePath });
    store.mint({ role: "client", label: "pidash-browser" });

    if (process.platform !== "win32") {
      assert.equal(fs.statSync(storePath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(storePath)).mode & 0o777, 0o700);
    }
  });

  it("persists SHA-256 digests without writing raw bearer tokens", () => {
    const dir = makeTempDir("ws-auth-digest-");
    const storePath = path.join(dir, "tokens.json");

    const store = createTokenStore({ storePath });
    const minted = store.mint({ role: "client", label: "pidash-browser" });

    const rawDisk = fs.readFileSync(storePath, "utf8");
    assert.equal(rawDisk.includes(minted.token), false, "raw bearer token must never be persisted");
    const parsed = JSON.parse(rawDisk);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.tokens.length, 1);
    assert.match(parsed.tokens[0].hashHex, /^[0-9a-f]{64}$/);
    assert.equal(parsed.tokens[0].scope, "client");
  });

  it("drops revoked tokens after store reload", () => {
    const dir = makeTempDir("ws-auth-revoke-");
    const storePath = path.join(dir, "tokens.json");

    const store1 = createTokenStore({ storePath });
    const kept = store1.mint({ role: "client", label: "keep" });
    const revokedDirect = store1.mint({ role: "client", label: "revoke-me" });
    const revokedSession = store1.mint({ role: "peer", sessionId: "sess-drop" });

    assert.equal(store1.revoke(revokedDirect.tokenId), true);
    assert.equal(store1.revokeBySession("sess-drop"), 1);

    const store2 = createTokenStore({ storePath });
    assert.ok(store2.verify(kept.token, "client"));
    assert.equal(store2.verify(revokedDirect.token), null);
    assert.equal(store2.verify(revokedSession.token), null);
  });

  it("rejects expired tokens after store reload", () => {
    const dir = makeTempDir("ws-auth-expire-");
    const storePath = path.join(dir, "tokens.json");
    let nowMs = 1_750_000_000_000;

    const store1 = createTokenStore({ storePath, now: () => nowMs });
    const expiring = store1.mint({ role: "client", ttlMs: 1_000 });

    nowMs += 2_000;
    const store2 = createTokenStore({ storePath, now: () => nowMs });
    assert.equal(store2.verify(expiring.token), null);
  });

  it("ignores malformed token store JSON files safely on startup", () => {
    const dir = makeTempDir("ws-auth-corrupt-");
    const badPath = path.join(dir, "corrupt.json");
    fs.writeFileSync(badPath, "{not-valid-json", { mode: 0o600 });

    const store = createTokenStore({ storePath: badPath });
    assert.deepEqual(store.list(), []);
  });
});
