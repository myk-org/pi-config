/**
 * WCAG AAA dark-theme contrast contract for PiDash, PiDiff, and Status Page (#1528, #1612).
 *
 * Ensures the canonical dark tokens in extensions/shared/ui/theme-tokens.css
 * (imported by pidash-ui and pidiff-ui, and inlined by statuspage) keep
 * secondary/muted text at >= 7.0 contrast on all dark surfaces while leaving
 * pidash-ui light mode (:root) intact.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const SHARED_THEME_CSS_PATH = resolve(REPO_ROOT, "extensions/shared/ui/theme-tokens.css");
const PIDASH_CSS_PATH = resolve(REPO_ROOT, "extensions/pidash/pidash-ui/src/styles.css");
const PIDIFF_CSS_PATH = resolve(REPO_ROOT, "extensions/pidiff/pidiff-ui/src/styles.css");
const STATUSPAGE_HTML_PATH = resolve(REPO_ROOT, "scripts/statuspage/statuspage.html");
const SESSION_SIDEBAR_PATH = resolve(
  REPO_ROOT,
  "extensions/pidash/pidash-ui/src/components/SessionSidebar.tsx",
);
const INFO_BAR_PATH = resolve(
  REPO_ROOT,
  "extensions/pidash/pidash-ui/src/components/InfoBar.tsx",
);

const WCAG_AAA_RATIO = 7.0;

/** Inline relative `@import "..."` rules from a stylesheet so token checks follow the real import graph. */
function inlineRelativeImports(cssPath: string): string {
  const source = readFileSync(cssPath, "utf8");
  const baseDir = dirname(cssPath);
  return source.replace(/@import\s+["'](\.[^"']+)["']\s*;/g, (_full, relPath: string) => {
    const importedPath = resolve(baseDir, relPath);
    return readFileSync(importedPath, "utf8");
  });
}

function extractTokensFromBlocks(
  css: string,
  selectorMatcher: (selector: string) => boolean,
): Record<string, string> {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const tokens: Record<string, string> = {};
  for (const match of withoutComments.matchAll(/([^{}@;]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim();
    if (!selectorMatcher(selector)) continue;
    for (const decl of match[2].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      tokens[decl[1]] = decl[2].trim();
    }
  }
  return tokens;
}

function resolveVarToken(name: string, env: Record<string, string>, depth = 0): string {
  assert.ok(depth < 8, `Circular CSS variable reference for ${name}`);
  const raw = env[name];
  assert.ok(raw, `Expected CSS variable ${name} to be defined`);
  const ref = raw.match(/^var\(\s*(--[a-z0-9-]+)\s*\)$/i);
  if (!ref) return raw;
  return resolveVarToken(ref[1], env, depth + 1);
}

function resolveDarkTokens(cssPath: string): Record<string, string> {
  const inlined = inlineRelativeImports(cssPath);
  const rootTokens = extractTokensFromBlocks(inlined, (sel) => sel === ":root");
  const darkTokens = extractTokensFromBlocks(inlined, (sel) =>
    sel
      .split(",")
      .map((part) => part.trim())
      .some((part) => part === ".dark" || part === ":root.dark" || part === '[data-theme="dark"]' || part === ':root[data-theme="dark"]'),
  );
  const merged = { ...rootTokens, ...darkTokens };
  const resolved: Record<string, string> = {};
  for (const key of Object.keys(merged)) {
    resolved[key] = resolveVarToken(key, merged);
  }
  return resolved;
}

function parseHexRgb(hex: string): [number, number, number] {
  const match = hex.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  assert.ok(match, `Expected 6-digit hex color, got "${hex}"`);
  return [
    Number.parseInt(match[1], 16),
    Number.parseInt(match[2], 16),
    Number.parseInt(match[3], 16),
  ];
}

function srgbToLinear(channel255: number): number {
  const srgb = channel255 / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex);
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

const pidashOwnCss = readFileSync(PIDASH_CSS_PATH, "utf8");
const pidashLight = extractTokensFromBlocks(pidashOwnCss, (sel) => sel === ":root");
const pidashDark = resolveDarkTokens(PIDASH_CSS_PATH);
const pidiffDark = resolveDarkTokens(PIDIFF_CSS_PATH);

const SHARED_DARK_TOKENS = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--border",
  "--input",
  "--ring",
] as const;

describe("pidash dark theme contrast", () => {
  it("meets WCAG AAA contrast for --muted-foreground on --background", () => {
    const ratio = contrastRatio(pidashDark["--muted-foreground"], pidashDark["--background"]);
    assert.ok(
      ratio >= WCAG_AAA_RATIO,
      `Expected ratio >= ${WCAG_AAA_RATIO}, got ${ratio.toFixed(2)}`,
    );
  });

  it("meets WCAG AAA contrast for --muted-foreground on --card", () => {
    const ratio = contrastRatio(pidashDark["--muted-foreground"], pidashDark["--card"]);
    assert.ok(
      ratio >= WCAG_AAA_RATIO,
      `Expected ratio >= ${WCAG_AAA_RATIO}, got ${ratio.toFixed(2)}`,
    );
  });

  it("meets WCAG AAA contrast for --muted-foreground on --muted", () => {
    const ratio = contrastRatio(pidashDark["--muted-foreground"], pidashDark["--muted"]);
    assert.ok(
      ratio >= WCAG_AAA_RATIO,
      `Expected ratio >= ${WCAG_AAA_RATIO}, got ${ratio.toFixed(2)}`,
    );
  });

  it("meets WCAG AAA contrast for --secondary-foreground on --secondary", () => {
    const ratio = contrastRatio(pidashDark["--secondary-foreground"], pidashDark["--secondary"]);
    assert.ok(
      ratio >= WCAG_AAA_RATIO,
      `Expected ratio >= ${WCAG_AAA_RATIO}, got ${ratio.toFixed(2)}`,
    );
  });

  it("meets WCAG AAA contrast for --foreground on --background", () => {
    const ratio = contrastRatio(pidashDark["--foreground"], pidashDark["--background"]);
    assert.ok(
      ratio >= WCAG_AAA_RATIO,
      `Expected ratio >= ${WCAG_AAA_RATIO}, got ${ratio.toFixed(2)}`,
    );
  });

  it("uses rootcoz border token in dark mode", () => {
    assert.equal(pidashDark["--border"], "#30363d");
    assert.equal(pidashDark["--sidebar-border"], "#30363d");
  });

  it("preserves light mode :root surface token in pidash-ui", () => {
    assert.equal(pidashLight["--background"], "oklch(1 0 0)");
    assert.equal(pidashLight["--foreground"], "oklch(0.145 0 0)");
  });

  it("preserves light mode :root muted text token in pidash-ui", () => {
    assert.equal(pidashLight["--muted-foreground"], "oklch(0.556 0 0)");
  });
});

describe("pidiff dark theme contrast", () => {
  it("meets WCAG AAA contrast for --muted-foreground on --background", () => {
    const ratio = contrastRatio(pidiffDark["--muted-foreground"], pidiffDark["--background"]);
    assert.ok(
      ratio >= WCAG_AAA_RATIO,
      `Expected ratio >= ${WCAG_AAA_RATIO}, got ${ratio.toFixed(2)}`,
    );
  });

  it("meets WCAG AAA contrast for --muted-foreground on --card", () => {
    const ratio = contrastRatio(pidiffDark["--muted-foreground"], pidiffDark["--card"]);
    assert.ok(
      ratio >= WCAG_AAA_RATIO,
      `Expected ratio >= ${WCAG_AAA_RATIO}, got ${ratio.toFixed(2)}`,
    );
  });

  it("meets WCAG AAA contrast for --muted-foreground on --muted", () => {
    const ratio = contrastRatio(pidiffDark["--muted-foreground"], pidiffDark["--muted"]);
    assert.ok(
      ratio >= WCAG_AAA_RATIO,
      `Expected ratio >= ${WCAG_AAA_RATIO}, got ${ratio.toFixed(2)}`,
    );
  });

  it("keeps pidiff dark palette synced with pidash dark tokens via theme-tokens.css", () => {
    for (const token of SHARED_DARK_TOKENS) {
      assert.equal(
        pidiffDark[token],
        pidashDark[token],
        `Expected pidiff ${token} to match pidash dark`,
      );
    }
  });
});

describe("statuspage dark theme contrast", () => {
  const sharedCss = readFileSync(SHARED_THEME_CSS_PATH, "utf8");
  const statusHtml = readFileSync(STATUSPAGE_HTML_PATH, "utf8");
  const styleBlock = statusHtml.split("<style>", 2)[1].split("</style>", 2)[0];
  // Strip @media (prefers-color-scheme: light) override block when inspecting dark tokens.
  const darkStyleOnly = styleBlock
    .replace("__SHARED_THEME_CSS__", sharedCss)
    .replace(/@media\s*\(prefers-color-scheme:\s*light\)\s*\{[\s\S]*$/m, "");
  const rootTokens = extractTokensFromBlocks(darkStyleOnly, (sel) => sel === ":root");
  const darkTokens = extractTokensFromBlocks(darkStyleOnly, (sel) =>
    sel
      .split(",")
      .map((part) => part.trim())
      .some((part) => part === '[data-theme="dark"]' || part === ':root[data-theme="dark"]'),
  );
  const merged = { ...rootTokens, ...darkTokens };

  it("maps statuspage surfaces and text to canonical shared tokens with WCAG AAA contrast", () => {
    const surface0 = resolveVarToken("--surface-0", merged);
    const surface1 = resolveVarToken("--surface-1", merged);
    const surface2 = resolveVarToken("--surface-2", merged);
    const text1 = resolveVarToken("--text-1", merged);
    const text2 = resolveVarToken("--text-2", merged);

    assert.equal(surface0, pidashDark["--background"]);
    assert.equal(surface1, pidashDark["--card"]);
    assert.equal(surface2, pidashDark["--secondary"]);
    assert.equal(text1, pidashDark["--foreground"]);
    assert.equal(text2, pidashDark["--muted-foreground"]);

    assert.ok(contrastRatio(text1, surface0) >= WCAG_AAA_RATIO);
    assert.ok(contrastRatio(text2, surface0) >= WCAG_AAA_RATIO);
    assert.ok(contrastRatio(text2, surface1) >= WCAG_AAA_RATIO);
    assert.ok(contrastRatio(text2, surface2) >= WCAG_AAA_RATIO);
  });
});

describe("pidash component opacity dimmers", () => {
  it("avoids sub-50% opacity dimming on inactive session rows", () => {
    const sidebarSource = readFileSync(SESSION_SIDEBAR_PATH, "utf8");
    assert.doesNotMatch(sidebarSource, /\bopacity-35\b/);
    assert.match(sidebarSource, /!s\.active\s*&&\s*"opacity-65"/);
  });

  it("avoids /50 muted text dimmers on InfoBar status counters", () => {
    const infoBarSource = readFileSync(INFO_BAR_PATH, "utf8");
    assert.doesNotMatch(infoBarSource, /text-muted-foreground\/50/);
  });
});
