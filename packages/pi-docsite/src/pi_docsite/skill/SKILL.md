---
name: pi-docsite
description: >-
  Generate and author documentation sites with pi-docsite. Use when building,
  rebuilding, fixing, or writing Markdown docs for any project using pi-docsite.
  Covers CLI flags, --install-skill, enforced Markdown authoring rules (lead
  summaries, GFM callouts, titled code blocks, stepped guides, link and anchor
  validation), nav.json, index.md hero frontmatter, and CI hygiene.
---

# pi-docsite

`pi-docsite` renders a directory of Markdown files (`docs/*.md`) into a deterministic static documentation website
(`index.html`, `<slug>.html`, `assets/*`, `search-index.json`, `llms.txt`, `llms-full.txt`).

## 1. Installing & Updating This Skill

Keep your installed `SKILL.md` in sync with the generator version:

```bash
# Install or update for Pi (~/.pi/agent/skills/pi-docsite/SKILL.md)
uvx pi-docsite --install-skill pi

# Other targets: agents | claude | cursor | gemini | project
uvx pi-docsite --install-skill project   # <repo>/.pi/skills/pi-docsite/SKILL.md
```

When `pi-docsite` detects a missing or outdated `SKILL.md` during a build, it prints an update command.

## 2. Building & Checking a Documentation Site

```bash
# Validate docs/*.md and rendered HTML in memory (writes zero files, exits 0/1)
uvx pi-docsite --check

# Build the static site into docs/
uvx pi-docsite --docs-dir docs \
  --tagline "One-line summary of the project" \
  --install-cmd "uv tool install my-project"
```

Key flags:

| Flag | Purpose |
| --- | --- |
| `--check` | Validate all `.md` sources and rendered HTML in memory without writing files |
| `--docs-dir DIR` | Source directory containing `*.md` and optional `nav.json` (default: `./docs`) |
| `--project-name NAME` | Override display name (defaults to git remote repo name) |
| `--repo-url URL` | Override GitHub repository URL (defaults to `origin` remote) |
| `--tagline TEXT` | One-line subtitle shown in the landing hero and `llms.txt` |
| `--install-cmd CMD` | Copyable quick-install command pill in the landing hero |
| `--version VER` | Optional version pill shown in the top bar and footer |
| `--badge-label LABEL` | Footer generator attribution label (default: `pi-docsite`) |
| `--install-skill [TARGET]` | Install or update bundled `SKILL.md` and exit |

## 3. Markdown Authoring Rules (Enforced on Every Build)

**Always run `uvx pi-docsite --check` after adding or editing any `docs/*.md` or `docs/nav.json` file.**
`--check` validates every Markdown source and rendered HTML page in memory without writing files, and exits non-zero
whenever a page violates any rule below (the same checks also run automatically on every full build).

### One H1 + Immediate Lead Summary

- Every page **must** have exactly one `# H1` title.
- Follow `# H1` immediately with a concise 1–2 sentence intro paragraph (or set `description:` in frontmatter).
  `pi-docsite` styles this paragraph as the page lead and reuses it as the 1-line summary in the Home page directory,
  search results, and `llms.txt`.

```markdown
---
description: Install the CLI, add project config, and run your first command in under a minute.
---

# Quickstart

Get installed and run your first workflow in under a minute.
```

### Structured Callouts (GFM Alerts)

- Use GitHub Flavored Alerts for callouts (`NOTE`, `TIP`, `IMPORTANT`, `WARNING`, `CAUTION`). Legacy `> **Note:**`
  syntax also renders as a callout, but prefer GFM syntax for new docs.
- Keep callouts concise (1–2 short paragraphs).
- **Never** cram a long shell pipeline (> 90 chars) into inline backticks inside a callout — use a fenced code block
  inside the blockquote instead:

```markdown
> [!NOTE]
> If global install fails with `EACCES`, configure a user-writable npm prefix:
>
> ```bash
> mkdir -p ~/.npm-global
> npm config set prefix ~/.npm-global
> export PATH="$HOME/.npm-global/bin:$PATH"
> ```
```

### Fenced Code Blocks (Always Labeled, Optional Filename)

- **Always** declare a language on every fenced code block (`bash`, `python`, `json`, `yaml`, `toml`, `text`, etc.).
  Never leave bare ```` ``` ```` fences.
- When showing a Markdown example that contains inner code fences, wrap the outer fence in four backticks
  (```` ````markdown ````) so the inner 3-backtick fence does not close the block early.
- Add `title="path/to/file"` on config or source snippets to render a filename header:

````markdown
```json title=".pi/pi-config-settings.json"
{
  "dco": true
}
```
````

- Split long `&&` shell pipelines across lines so readers can scan and copy them without horizontal scrolling.

### Heading Hierarchy & Automatic Stepped Guides

- Use `## H2` for major sections and `### H3` for sub-sections — **never skip levels** (no `H1 → H3` or `H2 → H4`).
  Both `H2` and `H3` automatically appear in the right-hand "On this page" TOC.
- For multi-step tutorials, use sequential numbered `### 1. ...`, `### 2. ...`, `### 3. ...` headings inside an `## H2`
  section — `pi-docsite` automatically renders them as a vertical numbered step timeline.

### Valid Internal Links, Images, Anchors & Rendered Output

- Link sibling pages using `<slug>.html`, never raw `<slug>.md`.
- Every same-page (`#section`) and cross-page (`page.html#section`) anchor must match an existing heading ID.
- Every relative image path (`![alt](images/foo.png)`) must exist on disk under the docs directory.
- Every fenced code block must be properly closed (no unclosed fences or raw ```` ``` ```` leaking into prose), and
  every GFM alert / heading / table must render cleanly rather than leaking raw Markdown into text.
- Put a blank line before every Markdown table and include a valid `| --- |` separator row (tables automatically wrap
  in responsive horizontal-scroll containers).
- Avoid raw HTML (`<div>`, `<table>`, inline styles) — `pi-docsite` sanitizes untrusted HTML and strips
  `<script>`/`<style>`/`<iframe>`/`<svg>`.

## 4. Navigation (`docs/nav.json`) & Optional Landing Hero (`docs/index.md`)

Curate sidebar order with `docs/nav.json`:

```json title="docs/nav.json"
{
  "groups": [
    { "name": "Getting Started", "pages": ["quickstart", "features", "configuration"] },
    { "name": "Reference", "pages": ["cli-reference"] }
  ]
}
```

- Every `*.md` file not listed in `nav.json` is automatically placed under `"More"` (never silently dropped).
- Per-page frontmatter `nav_group` and `nav_order` override `nav.json`.
- Optional `docs/index.md` configures landing page hero metadata without creating a duplicate sidebar entry:

```markdown title="docs/index.md"
---
tagline: Short one-line description shown under the project title.
install_command: uv tool install my-project
start_here: quickstart, features, configuration
---
```

## 5. CI, Pre-commit, GitHub Pages & AI Review Hygiene

- **GitHub Pages (recommended):** commit only `docs/*.md` and `docs/nav.json` (plus optional `docs/index.md`), and build
  plus upload in GitHub Actions with `uvx pi-docsite@latest --docs-dir docs`.
- **Committed HTML repos:** if a repo commits generated HTML, exclude generated files (`docs/*.html`, `docs/assets/*`,
  `docs/llms*.txt`, `docs/search-index.json`) in `.pr_agent.toml` `[ignore].glob` while keeping `docs/*.md` and
  `docs/nav.json` in review scope. `pi-docsite` prints the exact snippet if any generated file is uncovered.
- **Deterministic builds:** never hand-edit generated `.html` files; always edit `.md` sources and re-run `pi-docsite`.

### Pre-commit Hook (`.pre-commit-config.yaml`)

Run `pi-docsite --check` on docs changes locally and skip it in offline `pre-commit.ci` (where `uv` is unavailable):

```yaml title=".pre-commit-config.yaml"
ci:
  skip: [pi-docsite-check]

repos:
  - repo: local
    hooks:
      - id: pi-docsite-check
        name: pi-docsite --check (validate docs/*.md and rendered HTML)
        language: system
        entry: uvx pi-docsite@latest --check --docs-dir docs
        pass_filenames: false
        files: ^docs/
```

### Pull-Request Validation (`.github/workflows/docs-guard.yml`)

Validate `docs/*.md` and rendered HTML on every pull request before merge (pair with a diff guard when generated HTML
is built on `main` rather than committed):

```yaml title=".github/workflows/docs-guard.yml"
name: Docs Guard

on: pull_request

permissions:
  contents: read

jobs:
  docs-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: astral-sh/setup-uv@v6
      - name: Validate docs with pi-docsite --check
        run: uvx pi-docsite@latest --check --docs-dir docs
```
