import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../..");

const CANONICAL_TOKENS: Record<string, string> = {
  "--pi-bg": "#010409",
  "--pi-fg": "#ffffff",
  "--pi-card": "#0d1117",
  "--pi-popover": "#161b22",
  "--pi-secondary": "#161b22",
  "--pi-secondary-fg": "#e8ecf1",
  "--pi-muted": "#161b22",
  "--pi-muted-fg": "#c3cbd4",
  "--pi-accent": "#1c2128",
  "--pi-border": "#30363d",
  "--pi-ring": "#388bfd",
  "--pi-sidebar": "#0d1117",
  "--pi-sidebar-accent": "#1c2128",
  "--pi-sidebar-border": "#30363d",
  "--pi-scrollbar-thumb": "#30363d",
  "--pi-scrollbar-thumb-hover": "#656d76",
  "--pi-text-subtle": "#8b949e",
  "--pi-ok-soft": "#17331f",
  "--pi-warn-soft": "#2e2410",
  "--pi-bad-soft": "#331917",
  "--pi-info-soft": "#10243a",
};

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

    it("defines every canonical --pi-* palette token", () => {
      assert.ok(existsSync(tokensPath), "extensions/shared/ui/theme-tokens.css must exist");
      for (const [token, value] of Object.entries(CANONICAL_TOKENS)) {
        assert.match(
          css,
          new RegExp(`${token}:\\s*${value}\\b`),
          `expected ${token}: ${value} in theme-tokens.css`,
        );
      }
    });

    it("declares dark-mode selectors that outrank light :root blocks", () => {
      assert.match(css, /:root\.dark\b/, "must declare :root.dark to outrank later :root light blocks");
      assert.match(css, /:root\[data-theme="dark"\]/, 'must declare :root[data-theme="dark"]');
      assert.match(css, /\.dark\b/, "must support .dark selector");
      assert.match(css, /\[data-theme="dark"\]/, 'must support [data-theme="dark"] selector');
    });

    it("maps semantic shadcn/UI variables onto --pi-* tokens", () => {
      for (const semanticVar of [
        "--background: var(--pi-bg)",
        "--foreground: var(--pi-fg)",
        "--card: var(--pi-card)",
        "--popover: var(--pi-popover)",
        "--secondary: var(--pi-secondary)",
        "--secondary-foreground: var(--pi-secondary-fg)",
        "--muted: var(--pi-muted)",
        "--muted-foreground: var(--pi-muted-fg)",
        "--accent: var(--pi-accent)",
        "--border: var(--pi-border)",
        "--input: var(--pi-border)",
        "--ring: var(--pi-ring)",
        "--sidebar: var(--pi-sidebar)",
        "--sidebar-accent: var(--pi-sidebar-accent)",
        "--sidebar-border: var(--pi-sidebar-border)",
      ]) {
        assert.ok(css.includes(semanticVar), `expected ${semanticVar} in theme-tokens.css`);
      }
    });

    it("ships extensions/shared/ and scripts/statuspage/ in package.json files", () => {
      const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { files?: string[] };
      assert.ok(Array.isArray(pkg.files), "package.json must declare files");
      assert.ok(pkg.files.includes("extensions/shared/"), "package.json files must include extensions/shared/");
      assert.ok(pkg.files.includes("scripts/statuspage/"), "package.json files must include scripts/statuspage/");
    });
  });

  describe("PiDash theme wiring", () => {
    it("imports ../../../shared/ui/theme-tokens.css", () => {
      assert.ok(
        pidashCss.includes('@import "../../../shared/ui/theme-tokens.css";'),
        "PiDash styles.css must import ../../../shared/ui/theme-tokens.css",
      );
    });

    it('defaults index.html to class="dark"', () => {
      assert.match(pidashHtml, /<html[^>]*class="[^"]*\bdark\b/, 'PiDash index.html must default to class="dark"');
    });

    it("preserves light-mode :root tokens", () => {
      assert.match(pidashCss, /:root\s*\{[\s\S]*--background:\s*oklch\(1 0 0\)/, "PiDash light mode :root must stay intact");
    });

    it("does not duplicate the .dark palette block", () => {
      assert.doesNotMatch(
        pidashCss,
        /\.dark\s*\{[\s\S]*--background:\s*#010409/,
        "PiDash styles.css must not duplicate the .dark palette block",
      );
    });

    it("references shared scrollbar tokens in dark mode", () => {
      assert.ok(pidashCss.includes("var(--pi-scrollbar-thumb)"), "PiDash dark scrollbar must use --pi-scrollbar-thumb");
      assert.ok(
        pidashCss.includes("var(--pi-scrollbar-thumb-hover)"),
        "PiDash dark scrollbar hover must use --pi-scrollbar-thumb-hover",
      );
    });
  });

  describe("PiDiff theme wiring", () => {
    it("imports ../../../shared/ui/theme-tokens.css", () => {
      assert.ok(
        pidiffCss.includes('@import "../../../shared/ui/theme-tokens.css";'),
        "PiDiff styles.css must import ../../../shared/ui/theme-tokens.css",
      );
    });

    it('sets data-theme="dark" on index.html', () => {
      assert.match(pidiffHtml, /<html[^>]*data-theme="dark"/, 'PiDiff index.html must set data-theme="dark"');
    });

    it("does not duplicate dark palette hex literals", () => {
      assert.doesNotMatch(
        pidiffCss,
        /--background:\s*#010409/,
        "PiDiff styles.css must not duplicate dark palette literals",
      );
    });

    it("references shared scrollbar tokens", () => {
      assert.ok(pidiffCss.includes("var(--pi-scrollbar-thumb)"), "PiDiff scrollbar must use --pi-scrollbar-thumb");
      assert.ok(
        pidiffCss.includes("var(--pi-scrollbar-thumb-hover)"),
        "PiDiff scrollbar hover must use --pi-scrollbar-thumb-hover",
      );
    });
  });

  describe("Status Page theme wiring", () => {
    it('sets data-theme="dark" on statuspage.html', () => {
      assert.match(statusHtml, /<html[^>]*data-theme="dark"/, 'statuspage.html must set data-theme="dark"');
    });

    it("embeds __SHARED_THEME_CSS__ via statuspage.py and statuspage_server.py", () => {
      assert.ok(statusHtml.includes("__SHARED_THEME_CSS__"), "statuspage.html must include __SHARED_THEME_CSS__ placeholder");
      assert.ok(statusPy.includes("__SHARED_THEME_CSS__"), "statuspage.py must substitute __SHARED_THEME_CSS__");
      assert.ok(statusPy.includes("theme-tokens.css"), "statuspage.py must read theme-tokens.css");
      assert.ok(statusServerPy.includes("__SHARED_THEME_CSS__"), "statuspage_server.py fallback must substitute __SHARED_THEME_CSS__");
    });

    it("maps surface and soft-surface variables onto shared tokens", () => {
      for (const mapping of [
        "--surface-0: var(--background)",
        "--surface-1: var(--card)",
        "--surface-2: var(--secondary)",
        "--surface-hover: var(--accent)",
        "--ok-soft: var(--pi-ok-soft)",
        "--warn-soft: var(--pi-warn-soft)",
        "--bad-soft: var(--pi-bad-soft)",
        "--info-soft: var(--pi-info-soft)",
      ]) {
        assert.ok(statusHtml.includes(mapping), `statuspage.html must contain ${mapping}`);
      }
    });

    it("maps border, text, and info variables onto shared tokens", () => {
      for (const mapping of [
        "--border-strong: var(--border)",
        "--text-1: var(--foreground)",
        "--text-2: var(--muted-foreground)",
        "--text-3: var(--pi-text-subtle)",
        "--info: var(--ring)",
      ]) {
        assert.ok(statusHtml.includes(mapping), `statuspage.html must contain ${mapping}`);
      }
    });

    it("references shared scrollbar tokens", () => {
      assert.ok(statusHtml.includes("var(--pi-scrollbar-thumb)"), "statuspage.html must use --pi-scrollbar-thumb");
      assert.ok(
        statusHtml.includes("var(--pi-scrollbar-thumb-hover)"),
        "statuspage.html must use --pi-scrollbar-thumb-hover",
      );
    });
  });

  describe("built UI CSS bundles", () => {
    it("embeds canonical shared dark tokens in built PiDash CSS when dist/ is present", () => {
      const uiAssets = join(REPO, "extensions/pidash/pidash-ui/dist/assets");
      if (!existsSync(uiAssets)) return;
      const cssFiles = readdirSync(uiAssets).filter((f) => f.endsWith(".css"));
      assert.ok(cssFiles.length > 0, `expected built CSS bundle in ${uiAssets}`);
      const bundle = cssFiles.map((f) => readFileSync(join(uiAssets, f), "utf8")).join("\n");
      assert.ok(bundle.includes("--pi-bg:#010409"), "PiDash bundle must contain --pi-bg:#010409");
      assert.ok(bundle.includes("--pi-card:#0d1117"), "PiDash bundle must contain --pi-card:#0d1117");
      assert.ok(bundle.includes("--pi-border:#30363d"), "PiDash bundle must contain --pi-border:#30363d");
      assert.ok(bundle.includes("--pi-ring:#388bfd"), "PiDash bundle must contain --pi-ring:#388bfd");
    });

    it("embeds canonical shared dark tokens in built PiDiff CSS when dist/ is present", () => {
      const uiAssets = join(REPO, "extensions/pidiff/pidiff-ui/dist/assets");
      if (!existsSync(uiAssets)) return;
      const cssFiles = readdirSync(uiAssets).filter((f) => f.endsWith(".css"));
      assert.ok(cssFiles.length > 0, `expected built CSS bundle in ${uiAssets}`);
      const bundle = cssFiles.map((f) => readFileSync(join(uiAssets, f), "utf8")).join("\n");
      assert.ok(bundle.includes("--pi-bg:#010409"), "PiDiff bundle must contain --pi-bg:#010409");
      assert.ok(bundle.includes("--pi-card:#0d1117"), "PiDiff bundle must contain --pi-card:#0d1117");
      assert.ok(bundle.includes("--pi-border:#30363d"), "PiDiff bundle must contain --pi-border:#30363d");
      assert.ok(bundle.includes("--pi-ring:#388bfd"), "PiDiff bundle must contain --pi-ring:#388bfd");
    });
  });
});
