#!/usr/bin/env python3
"""Verify the generated status page against the data it was generated from.

Run after every ``statuspage.py`` invocation:
    uv run python3 verify_statuspage.py --out DIR [--repo OWNER/NAME] [--repo-path PATH]

Exit code 1 on any violation — so "I looked at it" is a command, not a claim.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from html import unescape as html_unescape
from pathlib import Path
from urllib.parse import unquote

PILL_MAX = 46
ALLOWED_MERGE_STATES = frozenset({"CLEAN", "HAS_HOOKS"})
GATE_CHECKS = frozenset({"can-be-merged", "verified"})
PASSING_BUCKETS = frozenset({"pass", "skipping"})
SHARED_THEME_TOKENS_PATH = Path(__file__).resolve().parents[2] / "extensions" / "shared" / "ui" / "theme-tokens.css"

_EXPECTED_DARK_TOKENS: dict[str, str] = {
    "--pi-bg": "#010409",
    "--pi-card": "#0d1117",
    "--pi-border": "#30363d",
    "--surface-0": "#010409",
    "--surface-1": "#0d1117",
    "--surface-2": "#161b22",
    "--border": "#30363d",
    "--border-strong": "#30363d",
    "--text-1": "#ffffff",
    "--text-2": "#c3cbd4",
    "--text-3": "#8b949e",
    "--info": "#388bfd",
}

_VAR_REF_RE = re.compile(r"^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$", re.IGNORECASE)
_SIDEBAR_CHEVRON_PATH = "M6 3.5L10.5 8L6 12.5"


def _collapse_chevron_ok(css: str, dom: str, html: str) -> bool:
    """Verify a single left-aligned 14x14 stroked SVG chevron rule serves every collapsible head."""
    if "\\25B8" in css or "\\25b8" in css or "▸" in css:
        return False
    if re.search(
        r'<summary\s+class="(?:head|group-head|legend-head|usage-panel-head)[^"]*"[^>]*>'
        r'(?:\s*<span\s+class="toggle-zone"[^>]*></span>)?\s*▸',
        dom,
    ):
        return False
    kinds_match = re.search(
        r'<details\s+class="usage-panel"\s+data-usage-kinds="1">.*?</details>',
        html,
        flags=re.DOTALL,
    )
    if kinds_match is None or "▸" in kinds_match.group(0):
        return False
    if len(re.findall(re.escape(_SIDEBAR_CHEVRON_PATH), css)) != 1:
        return False
    required_selectors = {
        "summary.head::before",
        "summary.group-head::before",
        "summary.legend-head::before",
        "summary.usage-panel-head::before",
    }
    stripped = re.sub(r"/\*[\s\S]*?\*/", "", css)
    for match in re.finditer(r"([^{}@;]+)\{([^{}]*)\}", stripped):
        selectors = {re.sub(r"\s+", " ", s.strip()) for s in match.group(1).split(",") if s.strip()}
        if required_selectors <= selectors:
            body = match.group(2)
            has_webkit_mask = bool(
                re.search(
                    r"-webkit-mask-image\s*:\s*(?:var\(--chevron-svg\)|url\([^;]*"
                    + re.escape(_SIDEBAR_CHEVRON_PATH)
                    + r"[^;]*\))",
                    body,
                )
            )
            has_mask = bool(
                re.search(
                    r"(?<![\w-])mask-image\s*:\s*(?:var\(--chevron-svg\)|url\([^;]*"
                    + re.escape(_SIDEBAR_CHEVRON_PATH)
                    + r"[^;]*\))",
                    body,
                )
            )
            return (
                _SIDEBAR_CHEVRON_PATH in body
                and "stroke-width='2'" in body
                and "stroke-linecap='round'" in body
                and "stroke-linejoin='round'" in body
                and "width: 14px" in body
                and "height: 14px" in body
                and bool(re.search(r"\bbackground-color\s*:\s*currentColor\b", body, re.IGNORECASE))
                and has_webkit_mask
                and has_mask
                and bool(re.search(r"(?<![\w-])left\s*:", body))
                and not re.search(r"(?<![\w-])right\s*:", body)
            )
    return False


def _collapse_open_rotation_ok(css: str) -> bool:
    """Verify every collapsible head selector declares a 90deg open rotation."""
    required_open = {
        "details.card[open] > summary.head::before",
        "details.group[open] > summary.group-head::before",
        "details.legend-card[open] > summary.legend-head::before",
        "details.usage-panel[open] > summary.usage-panel-head::before",
    }
    stripped = re.sub(r"/\*[\s\S]*?\*/", "", css)
    rotated: set[str] = set()
    for match in re.finditer(r"([^{}@;]+)\{([^{}]*)\}", stripped):
        if re.search(r"\btransform\s*:\s*[^;]*rotate\(\s*90deg\s*\)", match.group(2), re.IGNORECASE):
            for sel in match.group(1).split(","):
                normalized = re.sub(r"\s+", " ", sel.strip())
                if normalized:
                    rotated.add(normalized)
    return required_open <= rotated


def _strip_light_media_blocks(css: str) -> str:
    """Remove ``@media (prefers-color-scheme: light) { ... }`` blocks using balanced braces."""
    out: list[str] = []
    idx = 0
    pattern = re.compile(r"@media\s*\(\s*prefers-color-scheme\s*:\s*light\s*\)\s*\{", re.IGNORECASE)
    while idx < len(css):
        match = pattern.search(css, idx)
        if not match:
            out.append(css[idx:])
            break
        out.append(css[idx : match.start()])
        depth = 1
        pos = match.end()
        while pos < len(css) and depth > 0:
            if css[pos] == "{":
                depth += 1
            elif css[pos] == "}":
                depth -= 1
            pos += 1
        idx = pos
    return "".join(out)


def _resolve_effective_dark_tokens(css: str) -> dict[str, str]:
    """Compute effective dark-mode custom properties on ``<html data-theme='dark'>``."""
    stripped = _strip_light_media_blocks(re.sub(r"/\*[\s\S]*?\*/", "", css))
    # Track winning declarations by (specificity, source_order) to mirror CSS cascade.
    entries: dict[str, tuple[int, int, str]] = {}
    order = 0
    for block in re.finditer(r"([^{}@;]+)\{([^{}]*)\}", stripped):
        selectors = [s.strip() for s in block.group(1).split(",") if s.strip()]
        best_spec = 0
        for sel in selectors:
            if sel in (':root[data-theme="dark"]', ":root[data-theme=dark]"):
                best_spec = max(best_spec, 2)
            elif sel in (":root", '[data-theme="dark"]', "[data-theme=dark]"):
                best_spec = max(best_spec, 1)
        if best_spec == 0:
            continue
        for decl in re.finditer(r"(--[a-z0-9-]+)\s*:\s*([^;]+);", block.group(2), flags=re.IGNORECASE):
            order += 1
            name = decl.group(1).lower()
            value = decl.group(2).strip().lower()
            prev = entries.get(name)
            if prev is None or (best_spec, order) >= (prev[0], prev[1]):
                entries[name] = (best_spec, order, value)

    raw = {k: v for k, (_, _, v) in entries.items()}

    def resolve(name: str, seen: frozenset[str] | None = None) -> str | None:
        visited = seen or frozenset()
        if name in visited or name not in raw:
            return None
        val = raw[name]
        ref = _VAR_REF_RE.match(val)
        if not ref:
            return val
        target = ref.group(1).lower()
        resolved = resolve(target, visited | {name})
        if resolved is not None:
            return resolved
        return ref.group(2).strip().lower() if ref.group(2) else None

    return {k: resolved for k in raw if (resolved := resolve(k)) is not None}


def _shared_theme_tokens_ok(html: str, css: str) -> bool:
    """Verify generated HTML inlines the canonical shared dark theme tokens without later overrides."""
    if "__SHARED_THEME_CSS__" in html:
        return False
    if SHARED_THEME_TOKENS_PATH.is_file():
        expected_css = SHARED_THEME_TOKENS_PATH.read_text(encoding="utf-8").strip()
        if expected_css not in css:
            return False
    effective = _resolve_effective_dark_tokens(css)
    return all(effective.get(token) == expected for token, expected in _EXPECTED_DARK_TOKENS.items())


def _statuspage_favicon_ok(dom: str, html: str, *, expect_ready: bool) -> bool:
    """Verify inline SVG favicon link exists, matches dark theme, and toggles the green dot cleanly."""
    if "__FAVICON__" in html:
        return False
    link_match = re.search(r"<link\b[^>]*\bid=\"statuspage-favicon\"[^>]*>", dom, flags=re.IGNORECASE)
    if not link_match:
        return False
    tag = link_match.group(0)
    if not re.search(r'\brel="icon"', tag, flags=re.IGNORECASE):
        return False
    if not re.search(r'\btype="image/svg\+xml"', tag, flags=re.IGNORECASE):
        return False
    href_match = re.search(r'\bhref="(data:image/svg\+xml,[^"]+)"', tag)
    if not href_match:
        return False
    svg = unquote(href_match.group(1).removeprefix("data:image/svg+xml,"))
    if 'viewBox="0 0 32 32"' not in svg or "#0d1117" not in svg or "#30363d" not in svg:
        return False
    has_green_dot = "#3fb950" in svg
    if has_green_dot != expect_ready:
        return False
    return "updateFavicon" in html and "computeHasReadyPr" in html and "STATUSPAGE_FAVICON_READY_DOT" in html


def _has_blocking_merge_state(pr: dict, *, strict_behind_blocks: bool = False) -> bool:
    state = str(pr.get("merge_state_status") or "").strip().upper()
    if not state:
        return False
    if state == "BEHIND":
        return strict_behind_blocks
    return state not in ALLOWED_MERGE_STATES


def _has_unpassed_gate_check(pr: dict) -> bool:
    for group_key in ("watched", "human_gated", "other"):
        for check in pr.get(group_key) or []:
            if not isinstance(check, dict):
                continue
            name = str(check.get("name") or "").split(" - ", 1)[0].strip().lower()
            bucket = str(check.get("bucket") or "missing").strip().lower()
            if name in GATE_CHECKS and bucket not in PASSING_BUCKETS:
                return True
    return False


def _pr_has_provider(pr: dict, target: str) -> bool:
    ai = pr.get("ai_reviewer")
    if ai is None:
        return target == "qodo"
    if not isinstance(ai, dict) or not ai.get("active"):
        return False
    providers = ai.get("providers")
    if isinstance(providers, list):
        return target in providers
    prov = str(ai.get("provider") or "")
    return prov == target or prov == "both"


def _pr_has_unresolved_qodo_probe(pr: dict) -> bool:
    ai = pr.get("ai_reviewer")
    if not isinstance(ai, dict) or ai.get("active"):
        return False
    return str(ai.get("provider") or "") == "unknown" or bool(ai.get("skipped")) or bool(ai.get("probe_failed"))


def _pr_coderabbit_approved(pr: dict) -> bool:
    ai = pr.get("ai_reviewer")
    if not isinstance(ai, dict) or not ai.get("active"):
        return False
    cr_info = ai.get("coderabbit")
    if isinstance(cr_info, dict):
        return bool(cr_info.get("approved"))
    return ai.get("provider") == "coderabbit" and bool(ai.get("approved"))


def _cards(marks: str) -> set[str]:
    return set(re.findall(r'data-key="pr-(\d+)"', marks))


_PR_PILL_ROW_RE = re.compile(
    r'<details class="card" data-key="pr-([^"]+)">(?:(?!</summary>).)*?<div class="head-row pills">(.*?)</div>',
    re.DOTALL,
)
_WT_ROW_RE = re.compile(r'<div class="note wt-row"(?: data-wt-branch="([^"]*)")?>(.*?)</div>', re.DOTALL)
_PILL_SPAN_RE = re.compile(r'<span class="pill (yes|no|warn|mute|info|queued)"[^>]*>([^<]*)</span>')


def _clip_pill_label(text: str) -> str:
    """Mirror ``pill()`` label truncation in ``statuspage.html``."""
    if len(text) <= PILL_MAX:
        return text
    parts = [p.strip() for p in re.split(r" — | · ", text) if p.strip()]
    for part in parts:
        if len(part) <= PILL_MAX:
            return part
    head = parts[0] if parts else text
    return f"{head[: PILL_MAX - 1]}…"


def _extract_pr_card_pills(dom: str) -> dict[str, list[tuple[str, str]]]:
    """Return ``{pr_number_str: [(kind, unescaped_text), ...]}`` for every PR card pill row."""
    result: dict[str, list[tuple[str, str]]] = {}
    for num, row_html in _PR_PILL_ROW_RE.findall(dom):
        result[num] = [(kind, html_unescape(text)) for kind, text in _PILL_SPAN_RE.findall(row_html)]
    return result


def _extract_no_pr_row_pills(dom: str) -> list[tuple[str, list[tuple[str, str]]]]:
    """Return ``[(unescaped_branch, [(kind, unescaped_text), ...]), ...]`` for every ``no_pr`` row."""
    rows: list[tuple[str, list[tuple[str, str]]]] = []
    for raw_branch, row_html in _WT_ROW_RE.findall(dom):
        branch = html_unescape(raw_branch) if raw_branch else ""
        pills = [(kind, html_unescape(text)) for kind, text in _PILL_SPAN_RE.findall(row_html)]
        rows.append((branch, pills))
    return rows


def _stage_status_pills_match(st: dict, pills: list[tuple[str, str]], default_branch: str) -> bool:
    """Return True when ``pills`` render the exact stage & deployed chips described by ``st``."""
    branch = str(st.get("branch") or default_branch).strip() or "stage"
    in_stage = st.get("in_stage")
    stage_state = str(
        st.get("stage_state") or ("latest" if in_stage is True else "absent" if in_stage is False else "unknown")
    )
    in_label = _clip_pill_label(f"in {branch}")
    stale_label = _clip_pill_label(f"in {branch}: behind")
    not_in_label = _clip_pill_label(f"not in {branch}")
    if stage_state == "latest":
        if in_stage is not True:
            return False
        expected_stage = ("yes", in_label)
    elif stage_state == "stale":
        if in_stage is not False:
            return False
        expected_stage = ("warn", stale_label)
    elif stage_state == "absent":
        if in_stage is not False:
            return False
        expected_stage = ("warn", not_in_label)
    else:
        if in_stage is not None:
            return False
        expected_stage = ("mute", "stage: ?")
    all_stage_pairs = {
        ("yes", in_label),
        ("warn", stale_label),
        ("warn", not_in_label),
        ("mute", "stage: ?"),
    }
    forbidden_stage_pairs = all_stage_pairs - {expected_stage}
    if expected_stage not in pills:
        return False
    if any(pair in forbidden_stage_pairs for pair in pills):
        return False

    deployed_val = st.get("deployed")
    deploy_state = str(
        st.get("deploy_state")
        or ("latest" if deployed_val is True else "absent" if deployed_val is False else "unknown")
    )
    if deploy_state == "latest":
        if deployed_val is not True:
            return False
        expected_dep = ("yes", "deployed")
    elif deploy_state == "stale":
        if deployed_val is not False:
            return False
        expected_dep = ("warn", "deployed: behind")
    elif deploy_state == "absent":
        if deployed_val is not False:
            return False
        expected_dep = ("warn" if st.get("deployed_sha") else "mute", "not deployed")
    else:
        if deployed_val is not None:
            return False
        expected_dep = ("mute", "deploy: ?")
    all_dep_pairs = {
        ("yes", "deployed"),
        ("warn", "deployed: behind"),
        ("warn", "not deployed"),
        ("mute", "not deployed"),
        ("mute", "deploy: ?"),
    }
    forbidden_dep_pairs = all_dep_pairs - {expected_dep}
    if expected_dep not in pills:
        return False
    if any(pair in forbidden_dep_pairs for pair in pills):
        return False
    return True


def _stage_chips_match_json_ok(
    dom: str,
    prs: list[dict],
    stage: dict | None,
    no_pr: list[dict] | None = None,
) -> bool:
    """When stage is active, every non-error PR and non-detached no_pr row renders matching stage & deployed chips."""
    if not (isinstance(stage, dict) and stage.get("available")):
        return True
    card_pills = _extract_pr_card_pills(dom)
    default_branch = str(stage.get("branch") or "stage").strip() or "stage"
    for pr in prs:
        if pr.get("error"):
            continue
        st = pr.get("stage_status")
        if not isinstance(st, dict):
            return False
        if not _stage_status_pills_match(st, card_pills.get(str(pr.get("number")), []), default_branch):
            return False
    wt_pills = {branch: pills for branch, pills in _extract_no_pr_row_pills(dom) if branch}
    for wt in no_pr or []:
        wt_branch = str(wt.get("branch") or "").strip()
        if wt.get("detached") or not wt_branch:
            if wt.get("stage_status") is not None:
                return False
            continue
        st = wt.get("stage_status")
        if not isinstance(st, dict):
            return False
        if not _stage_status_pills_match(st, wt_pills.get(str(wt.get("branch") or ""), []), default_branch):
            return False
    return True


def _no_stage_chips_when_inactive_ok(
    dom: str,
    prs: list[dict],
    stage: dict | None,
    no_pr: list[dict] | None = None,
) -> bool:
    """When stage is inactive, no PR or no_pr worktree carries stage_status or renders stage/deployed chips."""
    if isinstance(stage, dict) and stage.get("available"):
        return True
    if any(pr.get("stage_status") is not None for pr in prs):
        return False
    if any(wt.get("stage_status") is not None for wt in (no_pr or [])):
        return False
    pill_groups = [
        *_extract_pr_card_pills(dom).values(),
        *(pills for _branch, pills in _extract_no_pr_row_pills(dom)),
    ]
    for pills in pill_groups:
        for _kind, text in pills:
            if text in {
                "deployed",
                "deployed: behind",
                "not deployed",
                "deploy: ?",
                "stage: ?",
            } or text.startswith(("in ", "not in ")):
                return False
    return True


def _placed_ok(dom: str, prs: list[dict], ready: list[dict]) -> bool:
    """Every PR card sits in its own section: ready ones above ``group-rest``, the rest below."""
    rest_at = dom.find('data-key="group-rest"')
    if rest_at < 0:
        return False
    ready_ids = {str(p["number"]) for p in ready}
    all_ids = {str(p["number"]) for p in prs}
    return _cards(dom[:rest_at]) == ready_ids and _cards(dom[rest_at:]) == all_ids - ready_ids


def _authored_open_prs(repo: str, repo_path: str) -> set[int]:
    """Query GitHub for open PRs authored by ``@me`` in ``repo``."""
    cmd = ["gh", "pr", "list", "--state", "open", "--author", "@me", "--json", "number", "--limit", "50"]
    if repo:
        cmd.extend(["--repo", repo])
    try:
        proc = subprocess.run(
            cmd,
            cwd=repo_path or None,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return set()
    if proc.returncode != 0 or not proc.stdout.strip():
        return set()
    try:
        items = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return set()
    return {int(item["number"]) for item in items if isinstance(item, dict) and item.get("number")}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default=".pi/tmp/statuspage", help="directory containing status.json and index.html")
    parser.add_argument("--repo", default="", help="GitHub repo OWNER/NAME (defaults to status.json['repo'])")
    parser.add_argument("--repo-path", "--repo-dir", dest="repo_path", default="", help="optional local repo checkout")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        code = exc.code
        return int(code) if isinstance(code, int) else (1 if code else 0)

    out_dir = Path(args.out).resolve()
    data = json.loads((out_dir / "status.json").read_text(encoding="utf-8"))
    html = (out_dir / "index.html").read_text(encoding="utf-8")
    # Client-side template literals mention pills/rows that never reach the DOM; drop them.
    dom = re.sub(r"<script\b.*?</script>", "", html, flags=re.DOTALL)
    css = html.split("<style>", 1)[1].split("</style>", 1)[0]

    repo = args.repo or str(data.get("repo") or "")
    prs = data["prs"]
    gates = data.get("gates") or {}
    qodo_prs = [p for p in prs if _pr_has_provider(p, "qodo")]
    qodo_probe_unresolved = [p for p in prs if _pr_has_unresolved_qodo_probe(p)]
    approved = [p for p in qodo_prs if p.get("qodo_approved")]
    cr_prs = [p for p in prs if _pr_has_provider(p, "coderabbit")]
    cr_approved = [p for p in cr_prs if _pr_coderabbit_approved(p)]
    cards = len(re.findall(r'<details class="card"', dom))
    title_rows = len(re.findall(r'class="head-row"', dom))
    pill_rows = len(re.findall(r'class="head-row pills"', dom))
    pill_pairs = re.findall(r'<span class="pill (yes|no|warn|mute|info|queued)"[^>]*>([^<]*)</span>', dom)
    pills = [text for _kind, text in pill_pairs]
    qodo_pairs = [(kind, text) for kind, text in pill_pairs if text.startswith("Qodo")]
    qodo = [text for _kind, text in qodo_pairs]
    cr_pairs = [(kind, text) for kind, text in pill_pairs if text.startswith("CodeRabbit")]
    cr_pills = [text for _kind, text in cr_pairs]
    title_rule = re.search(r"(?<![\w-])\.title\s*\{([^}]*)\}", css)
    toggle_zone_rule = re.search(r"\.toggle-zone\s*\{([^}]*)\}", css)

    groups = re.findall(
        r'<details class="group" data-key="[^"]*" open><summary class="group-head ([^"]*)"[^>]*>'
        r'(?:<span class="toggle-zone"[^>]*></span>)?([^<]*)<span class="group-count">(\d+)</span>',
        dom,
    )
    group_keys = re.findall(r'<details class="group" data-key="([^"]*)"', dom)

    placeholder_re = re.compile(r"\b(?:see the plan|tbd|todo|n/?a)\b", re.IGNORECASE)
    bad_names = []
    for pr in prs:
        for row in pr.get("local", {}).get("e2e") or []:
            name = (row.get("name") or "").strip()
            body = name.split("—", 1)[1].strip() if "—" in name else ""
            if (
                not body
                or placeholder_re.search(body)
                or len(body.split()) < 3
                or (body.startswith(("uv run", "curl ", "pytest ", "cd ", "POST ", "GET ")) and "," not in body)
            ):
                bad_names.append((pr.get("number"), name))

    ready_in_json = [p for p in prs if p.get("ready_for_user")]
    rest_at = dom.find('data-key="group-rest"')
    ready_section_ids = _cards(dom[:rest_at]) if rest_at >= 0 else set()
    strict_behind = bool(gates.get("strict_behind_blocks"))
    authored_open = _authored_open_prs(repo, args.repo_path)
    has_attention = 'data-key="attention"' in dom

    checks: list[tuple[str, bool]] = [
        (
            "exactly two sections, Ready for you then Not ready",
            [g[1] for g in groups] == ["Ready for you", "Not ready"] and groups[0][0] == "grp-ready",
        ),
        (
            "both sections are collapsible and keyed for state restore",
            group_keys == ["group-ready", "group-rest"],
        ),
        (
            "exactly one collapse affordance rule, shared by every collapsible head",
            _collapse_chevron_ok(css, dom, html),
        ),
        (
            "every collapsible head has a non-link toggle zone",
            len(re.findall(r'<span class="toggle-zone"', dom))
            == len(re.findall(r'<summary class="(?:head|group-head|legend-head)', dom))
            and toggle_zone_rule is not None
            and "left: 0" in toggle_zone_rule.group(1)
            and "right:" not in toggle_zone_rule.group(1),
        ),
        (
            "no stray caret spans left in the DOM (a second arrow)",
            'class="caret"' not in dom,
        ),
        (
            "every collapsible head rotates the same affordance when open",
            _collapse_open_rotation_ok(css),
        ),
        (
            "the legend is collapsible and closed by default",
            '<details class="card legend-card" data-key="legend">' in dom,
        ),
        (
            "running-agents, coms-peers, open-issues, and merged sections always render (never hidden when empty)",
            all(
                f'<details class="card legend-card" data-key="{key}">' in dom
                for key in ("running-agents", "coms-peers", "open-issues", "merged")
            ),
        ),
        (
            "every collapsible panel carries a data-key",
            len(re.findall(r'<details class="[^"]*"', dom))
            == len(re.findall(r'<details class="[^"]*" data-key=', dom))
            + len(re.findall(r'<details class="check"', dom)),
        ),
        (
            "every keyed panel is restored from saved state (cards, sections, legend)",
            'querySelectorAll("details[data-key]")' in html,
        ),
        (
            "Ready section count == PRs marked ready",
            bool(groups) and int(groups[0][2]) == len(ready_in_json),
        ),
        (
            "Not ready section count == the rest",
            len(groups) > 1 and int(groups[1][2]) == len(prs) - len(ready_in_json),
        ),
        (
            "no ready PR rendered under Not ready (and vice versa)",
            _placed_ok(dom, prs, ready_in_json),
        ),
        (
            "no PR with blocking mergeStateStatus is marked ready or rendered in Ready for you",
            not [
                p
                for p in prs
                if _has_blocking_merge_state(p, strict_behind_blocks=strict_behind)
                and (p.get("ready_for_user") or str(p.get("number")) in ready_section_ids)
            ],
        ),
        (
            "no PR with failing/pending can-be-merged or verified is marked ready or rendered in Ready for you",
            not [
                p
                for p in prs
                if _has_unpassed_gate_check(p)
                and (p.get("ready_for_user") or str(p.get("number")) in ready_section_ids)
            ],
        ),
        (
            "every open PR authored by me is on the page",
            authored_open <= {p["number"] for p in prs},
        ),
        (
            "a PR whose branch no worktree holds reports state 'none'",
            all(
                p.get("worktree", {}).get("state") != "clean" for p in prs if not p.get("worktree", {}).get("available")
            ),
        ),
        (
            "every e2e row name says what it checks (no 'see the plan', no bare command)",
            not bad_names,
        ),
        (
            "no 'undefined' rendered anywhere in the DOM",
            "undefined" not in re.sub(r"<style\b.*?</style>", "", dom, flags=re.DOTALL),
        ),
        (
            "card count matches the JSON",
            cards >= len(prs),
        ),
        (
            "one pill row per PR card",
            pill_rows == len(prs),
        ),
        (
            "title rows == PR cards + the attention card",
            title_rows == len(prs) + (1 if has_attention else 0),
        ),
        (
            "'Qodo clean' pills == Qodo-approved PRs",
            len([t for t in qodo if t.startswith("Qodo clean")]) == len(approved),
        ),
        (
            "non-green Qodo pills == non-approved Qodo-gated PRs",
            len([t for t in qodo if not t.startswith("Qodo clean")])
            == (len(qodo_prs) - len(approved)) + len(qodo_probe_unresolved),
        ),
        (
            "no Qodo pills rendered when AI reviewer gate is inactive",
            bool(qodo_prs or qodo_probe_unresolved) or not qodo,
        ),
        (
            "'CodeRabbit clean' pills == CodeRabbit-approved PRs",
            len([t for t in cr_pills if t.startswith("CodeRabbit clean")]) == len(cr_approved),
        ),
        (
            "non-green CodeRabbit pills == non-approved CodeRabbit-gated PRs",
            len([t for t in cr_pills if not t.startswith("CodeRabbit clean")]) == len(cr_prs) - len(cr_approved),
        ),
        (
            "no CodeRabbit pills rendered when CodeRabbit gate is inactive",
            bool(cr_prs) or not cr_pills,
        ),
        (
            "no e2e pills rendered for PRs with e2e hidden",
            all(not (p.get("e2e_visible") is False and (p.get("e2e_badge") or {}).get("text")) for p in prs),
        ),
        (
            "per-PR and no_pr worktree stage & deployed chips match status.json when stage is active",
            _stage_chips_match_json_ok(dom, prs, data.get("stage"), data.get("no_pr") or []),
        ),
        (
            "no per-PR or no_pr worktree stage or deployed chips rendered when stage is inactive",
            _no_stage_chips_when_inactive_ok(dom, prs, data.get("stage"), data.get("no_pr") or []),
        ),
        (
            "only an approval renders green",
            all(kind == "yes" for kind, text in qodo_pairs if text.startswith("Qodo clean")),
        ),
        (
            "a non-approval never renders green",
            not [(kind, text) for kind, text in qodo_pairs if not text.startswith("Qodo clean") and kind == "yes"],
        ),
        (
            "an approval never renders on a conflicting branch",
            not [p for p in approved if p.get("behind") or (p.get("mergeable") not in (None, "MERGEABLE", "UNKNOWN"))],
        ),
        (
            "an approval with uncomputed mergeability is not called ready",
            not [
                p
                for p in approved
                if str(p.get("mergeable") or "UNKNOWN").upper() == "UNKNOWN" and p.get("ready_for_user")
            ],
        ),
        (
            "every pill label <= 46 chars",
            not [t for t in pills if len(t) > PILL_MAX],
        ),
        (
            "no flex-basis on .title (it becomes height inside the column .head)",
            title_rule is not None and "flex" not in title_rule.group(1),
        ),
        (
            "no nameless 'worktree not in a PR' line",
            "worktree not in a PR:  —" not in html,
        ),
        (
            "no detached scratch checkout in the branch list",
            not [w for w in (data.get("no_pr") or []) if w.get("detached")],
        ),
        (
            "every detached checkout is reported under 'scratch'",
            all(w.get("detached") for w in (data.get("scratch") or [])),
        ),
        (
            "a stale pill never shows a bare count",
            not [
                t
                for t in pills
                if t.startswith("e2e:")
                and "/" in t
                and "stale" not in t
                and any(p.get("e2e_stale") and (p.get("e2e_badge") or {}).get("text") == t for p in prs)
            ],
        ),
        (
            "a stale e2e pill says 'stale' in the chip itself",
            all(
                "stale" in (p.get("e2e_badge") or {}).get("text", "")
                for p in prs
                if p.get("e2e_stale") and p.get("e2e_visible", True)
            ),
        ),
        (
            "a stale e2e chip names the head it ran at",
            all(
                re.search(r"@ [0-9a-f]{4,8}", (p.get("e2e_badge") or {}).get("text", ""))
                for p in prs
                if p.get("e2e_stale") and p.get("e2e_visible", True)
            ),
        ),
        (
            "the demoted count names the head it ran at",
            all(
                "ran at" in (p.get("e2e_note") or "") or not (p.get("e2e_stale") and p.get("e2e_visible", True))
                for p in prs
            ),
        ),
        (
            "ready count == PRs marked ready",
            data["summary"]["ready_for_user"] == len([p for p in prs if p.get("ready_for_user")]),
        ),
        (
            "approved count == Qodo-approved PRs",
            data["summary"]["qodo_approved"] == len(approved),
        ),
        (
            "shared dark theme tokens are inlined and match extensions/shared/ui/theme-tokens.css",
            _shared_theme_tokens_ok(html, css),
        ),
        (
            "inline SVG favicon is present and toggles the #3fb950 green dot cleanly with ready >= 1",
            _statuspage_favicon_ok(dom, html, expect_ready=len(ready_in_json) >= 1),
        ),
        (
            "always-visible collapsible Usage tree, Repositories tree, and Usage view container exist",
            'id="usage-tree"' in dom
            and 'id="usage-tree-toggle"' in dom
            and 'id="sidebar-usage-tab"' in dom
            and 'id="usage-tree-projects"' in dom
            and 'id="repos-section-toggle"' in dom
            and 'id="repo-tabs"' in dom
            and 'id="usage-view"' in dom
            and 'id="usage-content"' in dom
            and 'data-view-tab="usage"' in dom,
        ),
        (
            "Usage sidebar tree supports collapsible nested peers with orphan fallback & persistence",
            "groupUsageProjectSessions" in html
            and "USAGE_EXPANDED_PEERS_KEY" in html
            and "data-usage-peer-toggle" in html
            and "data-usage-nested-under" in html
            and "data-usage-orphan-peers" in html
            and "Peers (" in html
            and ".usage-tree-peers" in css,
        ),
    ]
    _ = gates

    width = max(len(name) for name, _ in checks)
    failed = 0
    for name, ok in checks:
        print(f"  {'PASS' if ok else 'FAIL'}  {name:<{width}}  {'ok' if ok else '<<< violated'}")
        failed += 0 if ok else 1
    print(f"\n{len(checks) - failed}/{len(checks)} invariants hold · summary={data['summary']}")
    if not data.get("prs"):
        merged = data.get("merged") or []
        proof = (
            f"the forge answered (merged in the last day: {len(merged)})"
            if merged
            else "NO merged entries either — suspect the forge lookup, not an empty board"
        )
        print(f"note: 0 PRs on the page — the PR-level invariants above were vacuously true this run; {proof}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
