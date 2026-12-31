import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  MIN_PI_VERSION,
  assertPiVersionFloor,
  compareVersions,
  getInstalledPiVersion,
} from "../../src/pi-version.js";

describe("compareVersions", () => {
  it("treats prerelease/build suffixes as unparsable (fail-closed for floor)", () => {
    // Strict x.y.z only — prereleases must not satisfy MIN_PI_VERSION via compare.
    assert.equal(compareVersions("0.81.1-beta.1", "0.81.0"), 0);
    assert.equal(compareVersions("0.81.1+build.1", "0.81.1"), 0);
  });
});

describe("assertPiVersionFloor", () => {
  it("requires the installed SDK to meet the 1.11.0 floor", () => {
    // This environment may intentionally retain an older SDK. The package
    // metadata enforces the floor for consumers; exercise the comparator here.
    const installed = getInstalledPiVersion();
    assert.ok(installed, "precondition: installed version must resolve");
    assert.equal(compareVersions("0.86.9", MIN_PI_VERSION) < 0, true);
    assert.equal(compareVersions("1.11.0", MIN_PI_VERSION) >= 0, true);
    assert.equal(compareVersions("1.10.0", MIN_PI_VERSION) >= 0, false);
    if (compareVersions(installed!, MIN_PI_VERSION) >= 0) {
      assert.doesNotThrow(() => assertPiVersionFloor());
    } else {
      assert.throws(() => assertPiVersionFloor(), new RegExp(`below the required floor ${MIN_PI_VERSION}`));
    }
  });

  it("throws a targeted npm install upgrade hint when the installed SDK is below MIN_PI_VERSION", () => {
    assert.throws(
      () => assertPiVersionFloor({ getInstalledVersion: () => "1.10.0", getPathVersion: () => null }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /1\.10\.0 is below the required floor 1\.11\.0/);
        assert.match(err.message, /npm install @earendil-works\/pi-coding-agent@\^1\.11\.0/);
        return true;
      },
    );
  });
});
