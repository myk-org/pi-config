/**
 * Trail #978 spawn-layer contract: what the child spawners put in `--tools`.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TRAIL_QUERY_TOOLS, trailToolsArgs, withTrailTools } from "../../../extensions/orchestrator/trail.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

let globalTmp: string;

beforeEach(() => {
  globalTmp = makeTempDir("trail-spawn-global-");
  setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
  clearSettingsCache();
});

afterEach(() => {
  setGlobalSettingsPath(null);
  clearSettingsCache();
  rmSync(globalTmp, { recursive: true, force: true });
});

function repo(trailEnable: boolean): string {
  const root = makeTempDir("trail-spawn-");
  mkdirSync(join(root, ".pi"), { recursive: true });
  writeFileSync(join(root, ".pi/pi-config-settings.json"), JSON.stringify({ trail_enable: trailEnable }));
  return root;
}

const QUERY_TOOLS = "trail_find_code,trail_find_all,trail_file_api,trail_trace_calls,trail_repo_map";

describe("trailToolsArgs & withTrailTools", () => {
  it("keeps unrestricted/empty lists unrestricted, appends non-duplicate Trail query tools when enabled, and preserves declared lists when disabled", () => {
    const enabledRepo = repo(true);
    const disabledRepo = repo(false);
    try {
      assert.deepEqual(trailToolsArgs(undefined, enabledRepo), []);
      assert.deepEqual(trailToolsArgs([], enabledRepo), []);
      assert.deepEqual(trailToolsArgs(["read", "bash", "edit"], enabledRepo), ["--tools", `read,bash,edit,${QUERY_TOOLS}`]);

      const [, dedupList] = trailToolsArgs(["read", "trail_find_code", "trail_repo_map"], enabledRepo);
      assert.deepEqual(dedupList!.split(","), ["read", "trail_find_code", "trail_repo_map", "trail_find_all", "trail_file_api", "trail_trace_calls"]);

      assert.deepEqual(trailToolsArgs(["read", "bash"], disabledRepo), ["--tools", "read,bash"]);
      assert.deepEqual(trailToolsArgs(undefined, disabledRepo), []);
    } finally {
      rmSync(enabledRepo, { recursive: true, force: true });
      rmSync(disabledRepo, { recursive: true, force: true });
    }

    // withTrailTools purity & edge cases
    assert.equal(withTrailTools(undefined, true), undefined);
    assert.deepEqual(withTrailTools([], true), []);
    const declared = ["read"];
    assert.deepEqual(withTrailTools(declared, false), ["read"]);
    assert.notEqual(withTrailTools(declared, false), declared);
    assert.equal(withTrailTools(["read", "bash"], true)!.length, 2 + TRAIL_QUERY_TOOLS.length);
  });
});
