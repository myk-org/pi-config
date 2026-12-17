"""Ensure docs enumerating package rules/ files stay in sync with rules/*.md."""

from __future__ import annotations

import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
RULES_DIR = REPO_ROOT / "rules"
RULE_REF_RE = re.compile(r"(?<![./\w])rules/(\d{2}-[a-z0-9-]+\.md)\b")


def test_every_package_rule_enumerated_in_docs() -> None:
    rule_files = sorted(p.name for p in RULES_DIR.glob("*.md"))
    assert rule_files, "Expected rules/*.md files"

    for doc_rel in ("docs/rules-and-layers.md", "contributing/repo-structure.md"):
        text = (REPO_ROOT / doc_rel).read_text(encoding="utf-8")
        missing = [name for name in rule_files if name not in text]
        assert not missing, f"{doc_rel} is missing rules/*.md entries: {missing}"


def test_doc_rule_file_references_exist() -> None:
    existing = {p.name for p in RULES_DIR.glob("*.md")}
    dangling: list[tuple[str, str]] = []

    for root_name in ("docs", "contributing"):
        for md_path in sorted((REPO_ROOT / root_name).rglob("*.md")):
            text = md_path.read_text(encoding="utf-8")
            for match in RULE_REF_RE.finditer(text):
                ref_name = match.group(1)
                if ref_name not in existing:
                    dangling.append((str(md_path.relative_to(REPO_ROOT)), ref_name))

    assert not dangling, f"Dangling rules/*.md references in docs/contributing: {dangling}"
