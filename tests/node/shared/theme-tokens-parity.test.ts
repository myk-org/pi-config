import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../..");

const pidashCss = readFileSync(join(REPO, "extensions/pidash/pidash-ui/src/styles.css"), "utf8");
const pidashHtml = readFileSync(join(REPO, "extensions/pidash/pidash-ui/index.html"), "utf8");
const pidiffCss = readFileSync(join(REPO, "extensions/pidiff/pidiff-ui/src/styles.css"), "utf8");
const pidiffHtml = readFileSync(join(REPO, "extensions/pidiff/pidiff-ui/index.html"), "utf8");
const statusHtml = readFileSync(join(REPO, "scripts/statuspage/statuspage.html"), "utf8");
const statusPy = readFileSync(join(REPO, "scripts/statuspage/statuspage.py"), "utf8");
const statusServerPy = readFileSync(join(REPO, "scripts/statuspage/statuspage_server.py"), "utf8");

describe("shared dark theme CSS tokens parity (#1612)", () => {
  describe("extensions/shared/ui/theme-tokens.css", () => {
    const tokensPath = join(REPO, "extensions/shared/ui/theme-tokens.css");
    const css = readFileSync(tokensPath, "utf8");

    it("declares dark-mode selectors that outrank light :root blocks and maps --pi-* tokens", () => {
      assert.ok(existsSync(tokensPath), "extensions/shared/ui/theme-tokens.css must exist");
      assert.match(css, /:root\.dark\b/, "must declare :root.dark to outrank later :root light blocks");
      assert.match(css, /:root\[data-theme="dark"\]/, 'must declare :root[data-theme="dark"]');
      assert.ok(css.includes("--background: var(--pi-bg)"));
      assert.ok(css.includes("--foreground: var(--pi-fg)"));
    });

    it("ships extensions/shared/ and scripts/statuspage/ in package.json files", () => {
      const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { files?: string[] };
      assert.ok(Array.isArray(pkg.files), "package.json must declare files");
      assert.ok(pkg.files.includes("extensions/shared/"), "package.json files must include extensions/shared/");
      assert.ok(pkg.files.includes("scripts/statuspage/"), "package.json files must include scripts/statuspage/");
    });
  });

  describe("cross-app theme wiring", () => {
    it("wires PiDash to shared theme-tokens.css without duplicating .dark palette", () => {
      assert.ok(pidashCss.includes('@import "../../../shared/ui/theme-tokens.css";'));
      assert.match(pidashHtml, /<html[^>]*class="[^"]*\bdark\b/);
      assert.match(pidashCss, /:root\s*\{[\s\S]*--background:\s*oklch\(1 0 0\)/);
      assert.doesNotMatch(pidashCss, /\.dark\s*\{[\s\S]*--background:\s*#010409/);
    });

    it("wires PiDiff to shared theme-tokens.css without duplicating dark literals", () => {
      assert.ok(pidiffCss.includes('@import "../../../shared/ui/theme-tokens.css";'));
      assert.match(pidiffHtml, /<html[^>]*data-theme="dark"/);
      assert.doesNotMatch(pidiffCss, /--background:\s*#010409/);
    });

    it("wires Status Page to __SHARED_THEME_CSS__ and shared token variables", () => {
      assert.match(statusHtml, /<html[^>]*data-theme="dark"/);
      assert.ok(statusHtml.includes("__SHARED_THEME_CSS__"));
      assert.ok(statusPy.includes("__SHARED_THEME_CSS__") && statusPy.includes("theme-tokens.css"));
      assert.ok(statusServerPy.includes("__SHARED_THEME_CSS__"));
      assert.ok(statusHtml.includes("--surface-0: var(--background)"));
      assert.ok(statusHtml.includes("--text-1: var(--foreground)"));
    });

    it("embeds shared dark tokens in built PiDash and PiDiff CSS bundles when dist/ is present", () => {
      for (const rel of ["extensions/pidash/pidash-ui/dist", "extensions/pidiff/pidiff-ui/dist"]) {
        const uiDist = join(REPO, rel);
        const uiAssets = join(uiDist, "assets");
        if (!existsSync(join(uiDist, "index.html")) || !existsSync(uiAssets)) continue;
        let cssFiles: string[];
        let bundle: string;
        try {
          cssFiles = readdirSync(uiAssets).filter((f) => f.endsWith(".css"));
          bundle = cssFiles.map((f) => readFileSync(join(uiAssets, f), "utf8")).join("\n");
        } catch (err) {
          // Skip if another parallel test swaps dist/ mid-read.
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
          throw err;
        }
        assert.ok(cssFiles.length > 0, `expected built CSS bundle in ${uiAssets}`);
        assert.ok(bundle.includes("--pi-bg:"), `${rel} bundle must include --pi-bg`);
        assert.ok(bundle.includes("--pi-card:"), `${rel} bundle must include --pi-card`);
      }
    });
  });
});
