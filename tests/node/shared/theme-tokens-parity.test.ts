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
};

describe("shared dark theme CSS tokens parity (#1612)", () => {
  it("defines the canonical dark palette and selectors in extensions/shared/ui/theme-tokens.css", () => {
    const tokensPath = join(REPO, "extensions/shared/ui/theme-tokens.css");
    assert.ok(existsSync(tokensPath), "extensions/shared/ui/theme-tokens.css must exist");
    const css = readFileSync(tokensPath, "utf8");

    for (const [token, value] of Object.entries(CANONICAL_TOKENS)) {
      assert.match(
        css,
        new RegExp(`${token}:\\s*${value}\\b`),
        `expected ${token}: ${value} in theme-tokens.css`,
      );
    }

    assert.match(css, /:root\.dark\b/, "must declare :root.dark to outrank later :root light blocks");
    assert.match(css, /:root\[data-theme="dark"\]/, "must declare :root[data-theme=\"dark\"]");
    assert.match(css, /\.dark\b/, "must support .dark selector");
    assert.match(css, /\[data-theme="dark"\]/, "must support [data-theme=\"dark\"] selector");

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

  it("imports theme-tokens.css in PiDash while preserving light :root and removing duplicated .dark tokens", () => {
    const css = readFileSync(join(REPO, "extensions/pidash/pidash-ui/src/styles.css"), "utf8");
    const html = readFileSync(join(REPO, "extensions/pidash/pidash-ui/index.html"), "utf8");

    assert.ok(
      css.includes('@import "../../../shared/ui/theme-tokens.css";'),
      "PiDash styles.css must import ../../../shared/ui/theme-tokens.css",
    );
    assert.match(html, /<html[^>]*class="[^"]*\bdark\b/, "PiDash index.html must default to class=\"dark\"");
    assert.match(css, /:root\s*\{[\s\S]*--background:\s*oklch\(1 0 0\)/, "PiDash light mode :root must stay intact");
    assert.doesNotMatch(
      css,
      /\.dark\s*\{[\s\S]*--background:\s*#010409/,
      "PiDash styles.css must not duplicate the .dark palette block",
    );
    assert.ok(css.includes("var(--pi-scrollbar-thumb)"), "PiDash dark scrollbar must use --pi-scrollbar-thumb");
    assert.ok(
      css.includes("var(--pi-scrollbar-thumb-hover)"),
      "PiDash dark scrollbar hover must use --pi-scrollbar-thumb-hover",
    );
  });

  it("imports theme-tokens.css in PiDiff, sets data-theme=\"dark\", and removes duplicated dark palette", () => {
    const css = readFileSync(join(REPO, "extensions/pidiff/pidiff-ui/src/styles.css"), "utf8");
    const html = readFileSync(join(REPO, "extensions/pidiff/pidiff-ui/index.html"), "utf8");

    assert.ok(
      css.includes('@import "../../../shared/ui/theme-tokens.css";'),
      "PiDiff styles.css must import ../../../shared/ui/theme-tokens.css",
    );
    assert.match(html, /<html[^>]*data-theme="dark"/, "PiDiff index.html must set data-theme=\"dark\"");
    assert.doesNotMatch(
      css,
      /--background:\s*#010409/,
      "PiDiff styles.css must not duplicate dark palette literals",
    );
    assert.ok(css.includes("var(--pi-scrollbar-thumb)"), "PiDiff scrollbar must use --pi-scrollbar-thumb");
    assert.ok(
      css.includes("var(--pi-scrollbar-thumb-hover)"),
      "PiDiff scrollbar hover must use --pi-scrollbar-thumb-hover",
    );
  });

  it("maps Status Page surfaces, borders, text, and scrollbars onto shared theme tokens", () => {
    const html = readFileSync(join(REPO, "scripts/statuspage/statuspage.html"), "utf8");
    const py = readFileSync(join(REPO, "scripts/statuspage/statuspage.py"), "utf8");
    const serverPy = readFileSync(join(REPO, "scripts/statuspage/statuspage_server.py"), "utf8");

    assert.match(html, /<html[^>]*data-theme="dark"/, "statuspage.html must set data-theme=\"dark\"");
    assert.ok(html.includes("__SHARED_THEME_CSS__"), "statuspage.html must include __SHARED_THEME_CSS__ placeholder");
    assert.ok(py.includes("__SHARED_THEME_CSS__"), "statuspage.py must substitute __SHARED_THEME_CSS__");
    assert.ok(py.includes("theme-tokens.css"), "statuspage.py must read theme-tokens.css");
    assert.ok(serverPy.includes("__SHARED_THEME_CSS__"), "statuspage_server.py fallback must substitute __SHARED_THEME_CSS__");

    for (const mapping of [
      "--surface-0: var(--background)",
      "--surface-1: var(--card)",
      "--surface-2: var(--secondary)",
      "--border-strong: var(--border)",
      "--text-1: var(--foreground)",
      "--text-2: var(--muted-foreground)",
      "--info: var(--ring)",
      "var(--pi-scrollbar-thumb)",
      "var(--pi-scrollbar-thumb-hover)",
    ]) {
      assert.ok(html.includes(mapping), `statuspage.html must contain ${mapping}`);
    }
  });

  it("includes shared dark theme tokens in built PiDash and PiDiff CSS bundles when dist/ is present", () => {
    for (const uiAssets of [
      join(REPO, "extensions/pidash/pidash-ui/dist/assets"),
      join(REPO, "extensions/pidiff/pidiff-ui/dist/assets"),
    ]) {
      if (!existsSync(uiAssets)) continue;
      const cssFiles = readdirSync(uiAssets).filter((f) => f.endsWith(".css"));
      assert.ok(cssFiles.length > 0, `expected built CSS bundle in ${uiAssets}`);
      const bundle = cssFiles.map((f) => readFileSync(join(uiAssets, f), "utf8")).join("\n");
      assert.ok(bundle.includes("--pi-bg:#010409"), `${uiAssets} bundle must contain --pi-bg:#010409`);
      assert.ok(bundle.includes("--pi-card:#0d1117"), `${uiAssets} bundle must contain --pi-card:#0d1117`);
      assert.ok(bundle.includes("--pi-border:#30363d"), `${uiAssets} bundle must contain --pi-border:#30363d`);
      assert.ok(bundle.includes("--pi-ring:#388bfd"), `${uiAssets} bundle must contain --pi-ring:#388bfd`);
    }
  });
});
