import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("shared dark theme CSS tokens parity (#1612)", () => {
  describe("extensions/shared/ui/theme-tokens.css", () => {
    it("ships extensions/shared/ and scripts/statuspage/ in package.json files", () => {
      const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { files?: string[] };
      assert.ok(Array.isArray(pkg.files), "package.json must declare files");
      assert.ok(pkg.files.includes("extensions/shared/"), "package.json files must include extensions/shared/");
      assert.ok(pkg.files.includes("scripts/statuspage/"), "package.json files must include scripts/statuspage/");
    });
  });

  describe("cross-app theme wiring", () => {
    // The bundle check below is skipped without dist/, so the sources are checked too.
    it("imports the shared dark tokens in PiDash and PiDiff", () => {
      for (const ui of ["extensions/pidash/pidash-ui", "extensions/pidiff/pidiff-ui"]) {
        const css = readFileSync(join(REPO, ui, "src/styles.css"), "utf8");
        assert.match(css, /@import\s+"[^"]*shared\/ui\/theme-tokens\.css"/, `${ui} must import the shared dark tokens`);
      }
    });

    it("embeds shared dark tokens in built PiDash and PiDiff CSS bundles when dist/ is present", async () => {
      for (const rel of ["extensions/pidash/pidash-ui/dist", "extensions/pidiff/pidiff-ui/dist"]) {
        const uiDist = join(REPO, rel);
        if (!existsSync(uiDist)) continue;
        const uiAssets = join(uiDist, "assets");
        let cssFiles: string[] = [];
        let bundle = "";
        for (let attempt = 1; ; attempt++) {
          try {
            if (!existsSync(join(uiDist, "index.html")) || !existsSync(uiAssets)) {
              const err = new Error(`ENOENT: missing index.html or assets in ${uiDist}`) as NodeJS.ErrnoException;
              err.code = "ENOENT";
              throw err;
            }
            cssFiles = readdirSync(uiAssets).filter((f) => f.endsWith(".css"));
            bundle = cssFiles.map((f) => readFileSync(join(uiAssets, f), "utf8")).join("\n");
            if (cssFiles.length > 0 || attempt >= 5) break;
          } catch (err) {
            // Retry briefly if another parallel test swaps dist/ mid-read; fail loudly after 5 attempts.
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT" || attempt >= 5) throw err;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.ok(cssFiles.length > 0, `expected built CSS bundle in ${uiAssets}`);
        assert.ok(bundle.includes("--pi-bg:"), `${rel} bundle must include --pi-bg`);
        assert.ok(bundle.includes("--pi-card:"), `${rel} bundle must include --pi-card`);
      }
    });
  });
});
