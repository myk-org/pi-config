/**
 * Regression & parity suite for issue #1568:
 * Eliminate `/reload` stale Node `.mjs` ESM cache crashes when importing Podman helpers.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";


const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");



describe("Podman TS/MJS parity & plain-Node compatibility (#1568)", () => {

  it("loads podman-peer-image.mjs and coms-peer-supervisor.mjs under plain Node inside node_modules (#1958)", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-1958-nm-install-"));
    try {
      const pkgDir = path.join(tmpRoot, "node_modules", "pi-orchestrator-config");
      fs.mkdirSync(path.join(pkgDir, "scripts"), { recursive: true });
      fs.mkdirSync(path.join(pkgDir, "extensions", "shared"), { recursive: true });
      fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "pi-orchestrator-config", type: "module" }));
      for (const rel of [
        "scripts/podman-peer-image.mjs",
        "scripts/coms-peer-supervisor.mjs",
        "extensions/shared/podman-peer-spec.cjs",
        "extensions/shared/logger-core.mjs",
        "extensions/shared/install-logger.mjs",
        "extensions/shared/pi-agent-dir-parser.mjs",
      ]) {
        fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(pkgDir, rel));
      }

      const installedImageUrl = `file://${path.join(pkgDir, "scripts", "podman-peer-image.mjs")}`;
      const out = execFileSync(
        process.execPath,
        ["--input-type=module", "-e", `import * as m from ${JSON.stringify(installedImageUrl)}; console.log(JSON.stringify(m.validatePodmanMemory('4G')));`],
        { encoding: "utf8", timeout: 10_000 },
      ).trim();
      assert.deepEqual(JSON.parse(out), { ok: true, value: "4g" });

      let exitCode: number | null = null;
      try {
        execFileSync(process.execPath, [path.join(pkgDir, "scripts", "coms-peer-supervisor.mjs")], { stdio: "pipe", timeout: 10_000 });
      } catch (err: any) {
        exitCode = err?.status ?? null;
      }
      assert.equal(exitCode, 2);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
