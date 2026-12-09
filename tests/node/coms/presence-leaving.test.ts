import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSessionStillRegistered, shouldAnnouncePeerLeft, shouldEvictOnLeaving } from "../../../extensions/coms/coms-shared.js";

describe("presence leaving & reload eviction", () => {
  const OLD_SID = "sid-old-session";
  const NEW_SID = "sid-new-session";

  it("evicts only the departing session (with name fallback for legacy peers) and suppresses peer-left when a replacement is live", () => {
    assert.equal(shouldEvictOnLeaving(OLD_SID, "peerx", "peerx", OLD_SID), true);
    assert.equal(shouldEvictOnLeaving(NEW_SID, "peerx", "peerx", OLD_SID), false);
    assert.equal(shouldEvictOnLeaving(OLD_SID, "other", "peerx", OLD_SID), false);
    assert.equal(shouldEvictOnLeaving(NEW_SID, "peerx", "peerx", undefined), true);
    assert.equal(shouldEvictOnLeaving(NEW_SID, "peerx", "peerx", ""), true);

    // Reload sequence: new session registered, old announces leaving -> old evicted, silent announcement
    const cards = new Map([[NEW_SID, { name: "peerx" }], [OLD_SID, { name: "peerx" }]]);
    for (const [sid, card] of [...cards.entries()]) {
      if (!shouldEvictOnLeaving(sid, card.name, "peerx", OLD_SID)) continue;
      cards.delete(sid);
      assert.equal(shouldAnnouncePeerLeft(cards.values(), card.name), false);
    }
    assert.deepEqual([...cards.keys()], [NEW_SID]);

    // Genuine departure & unrelated surviving peer both announce
    assert.equal(shouldAnnouncePeerLeft([], "peerx"), true);
    assert.equal(shouldAnnouncePeerLeft([{ name: "someone-else" }], "peerx"), true);
  });

  it("checks stable-sid registration on disk so predecessor unlink does not evict a re-registered peer (and twins do not mask departure)", () => {
    const dir = join(tmpdir(), `coms-registry-${process.pid}-presence`);
    const readReg = () => !existsSync(dir) ? [] : readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(dir, f), "utf-8")));
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    try {
      // Re-registered stable sid survives predecessor unlink
      writeFileSync(join(dir, "sid-stable.json"), JSON.stringify({ coms_session_id: "sid-stable", name: "peerx" }));
      assert.equal(isSessionStillRegistered(readReg(), "sid-stable"), true);

      // Departed stable sid with same-name twin does NOT stay registered
      rmSync(join(dir, "sid-stable.json"), { force: true });
      writeFileSync(join(dir, "sid-other.json"), JSON.stringify({ coms_session_id: "sid-other", name: "peerx" }));
      assert.equal(isSessionStillRegistered(readReg(), "sid-stable"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
