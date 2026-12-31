"""Tests for the reviews address subcommand."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from click.testing import CliRunner

from myk_pi_tools.reviews.address import (
    AddressError,
    RepliesFileError,
    apply_replies,
    parse_replies_file,
)
from myk_pi_tools.reviews.commands import reviews


def _entry(
    path: str = "src/a.py", line: int = 10, body: str = "Fix the loop boundary in parser", **kw: Any
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "thread_id": "T1",
        "path": path,
        "line": line,
        "body": body,
        "status": "pending",
        "reply": "",
        "type": "qodo_bug",
        "priority": "HIGH",
    }
    entry.update(kw)
    return entry


def _sample_data() -> dict[str, Any]:
    return {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            # Thread + sticky pair for the same finding (fetch emits both)
            _entry(thread_id="T1"),
            _entry(thread_id=None),
            _entry(path="src/b.py", line=3, body="Unused import os", type="qodo_finding", priority="LOW"),
            _entry(path="src/c.py", line=5, body="Old finding", is_auto_skipped=True),
        ],
        "coderabbit": [
            _entry(path="src/d.py", line=7, body="Nit: rename variable", thread_id="T9", type=None),
        ],
    }


def _write_reviews_json(directory: Path, data: dict[str, Any], name: str = "pr-42-reviews.json") -> Path:
    path = directory / name
    path.write_text(json.dumps(data), encoding="utf-8")
    return path


def _replies_file(tmp_path: Path, lines: list[str]) -> Path:
    f = tmp_path / "replies.txt"
    f.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return f


def _patch_post_store(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, str]]:
    """Replace post.run/store.run with recorders; return the call log.

    The fake post mimics the real one: it stamps posted_at on every
    non-pending entry it processes, so the address flow's posted-verification
    sees them as successfully posted.
    """
    calls: list[tuple[str, str]] = []

    def fake_post(path: str) -> None:
        calls.append(("post", path))
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        for src in ("human", "qodo", "coderabbit"):
            for entry in data.get(src, []):
                if entry.get("status") not in (None, "pending") and not entry.get("is_auto_skipped"):
                    entry["posted_at"] = "2025-01-01T00:00:00Z"
        Path(path).write_text(json.dumps(data), encoding="utf-8")

    def fake_store(path: str) -> None:
        calls.append(("store", path))

    monkeypatch.setattr("myk_pi_tools.reviews.post.run", fake_post)
    monkeypatch.setattr("myk_pi_tools.reviews.store.run", fake_store)
    return calls


# ---------------------------------------------------------------------------
# parse_replies_file
# ---------------------------------------------------------------------------


def test_parse_replies_file(tmp_path: Path) -> None:
    """Valid lines, comments and blank lines parse into rules."""
    f = _replies_file(
        tmp_path,
        [
            "# comment",
            "",
            "src/a.py:10|Fixed the boundary in abc1234",
            "src/a.py:12~loop boundary|Fixed only the loop finding",
            "src/a.py:13~Bug: race in parser|colons fine",
            "src/b.py:*|Same reply for every finding in this file",
            "*|All findings fixed in def5678",
        ],
    )
    rules = parse_replies_file(f)
    assert rules == [
        {"path": "src/a.py", "line": 10, "disc": None, "reply": "Fixed the boundary in abc1234"},
        {"path": "src/a.py", "line": 12, "disc": "loop boundary", "reply": "Fixed only the loop finding"},
        {"path": "src/a.py", "line": 13, "disc": "Bug: race in parser", "reply": "colons fine"},
        {"path": "src/b.py", "line": None, "file_wildcard": True, "reply": "Same reply for every finding in this file"},
        {"path": None, "line": None, "reply": "All findings fixed in def5678"},
    ]


@pytest.mark.parametrize(
    "line",
    [
        "src/a.py|no line separator style",  # missing :<line>
        "src/a.py:ten|bad line number",  # non-integer line
        "src/a.py:10|",  # empty reply
        "no pipe at all",
        ":10|missing path",
    ],
)
def test_parse_replies_file_malformed(tmp_path: Path, line: str) -> None:
    """Malformed lines raise RepliesFileError with file:line context."""
    f = tmp_path / "replies.txt"
    f.write_text(line, encoding="utf-8")
    with pytest.raises(RepliesFileError, match="replies.txt:1"):
        parse_replies_file(f)


# ---------------------------------------------------------------------------
# apply_replies
# ---------------------------------------------------------------------------


def test_apply_replies_mapping_file() -> None:
    """(path, line) rules match pending findings by location; the thread +
    sticky pair for the same (path, line, body-prefix) forms one group."""
    data = _sample_data()
    rules = [{"path": "src/a.py", "line": 10, "reply": "Fixed in abc1234"}]
    groups = apply_replies(data, rules, "addressed")

    assert len(groups) == 1
    assert len(groups[0]) == 2  # both entries updated together
    assert {e["thread_id"] for e in groups[0]} == {"T1", None}
    for entry in data["qodo"][:2]:
        assert entry["status"] == "addressed"
        assert entry["reply"] == "Fixed in abc1234"
    # Unmatched and auto-skipped entries stay pending
    assert data["qodo"][2]["status"] == "pending"
    assert data["qodo"][3]["status"] == "pending"
    assert data["coderabbit"][0]["status"] == "pending"


def test_apply_replies_wildcard() -> None:
    """'*' matches every pending finding (but not auto-skipped ones), and a
    (path, line) rule wins over a wildcard rule for the same finding."""
    data = _sample_data()
    rules: list[dict[str, Any]] = [{"path": None, "line": None, "reply": "All fixed in def5678"}]
    groups = apply_replies(data, rules, "addressed")

    assert len(groups) == 3  # a.py pair (1 group), b.py, d.py
    assert all(e["status"] == "addressed" and e["reply"] == "All fixed in def5678" for g in groups for e in g)
    assert data["qodo"][3]["status"] == "pending"  # auto-skipped untouched

    data = _sample_data()
    rules = [
        {"path": None, "line": None, "reply": "generic"},
        {"path": "src/a.py", "line": 10, "reply": "specific"},
    ]
    apply_replies(data, rules, "addressed")
    assert data["qodo"][0]["reply"] == "specific"
    assert data["qodo"][2]["reply"] == "generic"


# ---------------------------------------------------------------------------
# CLI (CliRunner)
# ---------------------------------------------------------------------------


def test_cli_no_match_keeps_unrelated_addressed_entries(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A mapping that matches nothing never posts/stores — even with unposted
    or posted-but-unconsumed entries present, the JSON survives."""
    calls = _patch_post_store(monkeypatch)
    data = _sample_data()
    data["qodo"][2]["status"] = "skipped"  # previously addressed, unposted, unrelated
    data["qodo"][2]["reply"] = "Removed the unused import in abc1234"
    json_path = _write_reviews_json(tmp_path, data)
    replies = _replies_file(tmp_path, ["src/zzz.py:99|nothing here"])

    result = CliRunner().invoke(reviews, ["address", "--json", str(json_path), "--replies", str(replies)])

    assert result.exit_code == 1
    assert calls == []  # no post, no store — the JSON is not consumed
    saved = json.loads(json_path.read_text(encoding="utf-8"))
    assert saved["qodo"][2]["status"] == "skipped"  # unchanged
    assert json_path.exists()


# ---------------------------------------------------------------------------
# Retry after failed post: unposted entries stay correctable (finding 3)
# ---------------------------------------------------------------------------


def test_apply_replies_retry_semantics_for_unposted_and_posted_entries() -> None:
    """A rule re-applies to entries a previous run saved but failed to post;
    entries with a posted_at marker are never re-addressed."""
    data = _sample_data()
    for e in data["qodo"][:2]:
        e["status"] = "addressed"
        e["reply"] = "old rejected reply"
    rules = [{"path": "src/a.py", "line": 10, "reply": "corrected in abc1234"}]
    groups = apply_replies(data, rules, "addressed")

    assert len(groups) == 1
    for e in data["qodo"][:2]:
        assert e["reply"] == "corrected in abc1234"
        assert e["status"] == "addressed"

    data = _sample_data()
    data["qodo"][0]["status"] = "addressed"
    data["qodo"][0]["reply"] = "posted reply"
    data["qodo"][0]["posted_at"] = "2025-01-01T00:00:00Z"
    rules = [{"path": "src/a.py", "line": 10, "reply": "corrected in abc1234"}]
    groups = apply_replies(data, rules, "addressed")

    assert data["qodo"][0]["reply"] == "posted reply"  # posted member untouched
    assert data["qodo"][1]["reply"] == "corrected in abc1234"  # unposted sticky member updated
    assert len(groups) == 1
    assert len(groups[0]) == 1


# ---------------------------------------------------------------------------
# Posted-but-unresolved entries are resumed, not abandoned (round 2, finding 5)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("node_only", [False, True])
def test_cli_resumes_posted_unresolved_entries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, node_only: bool
) -> None:
    """When only posted-but-unresolved entries remain, post retries the resolve
    and store runs — for thread records and for REST-fetched node-only records."""
    calls = _patch_post_store(monkeypatch)
    data = _sample_data()
    data["qodo"][0]["status"] = "addressed"
    data["qodo"][0]["reply"] = "Fixed in abc1234"
    data["qodo"][0]["posted_at"] = "2025-01-01T00:00:00Z"  # reply posted, resolve failed
    if node_only:
        data["qodo"][0]["thread_id"] = None  # REST-fetched: only the node_id is known
        data["qodo"][0]["node_id"] = "PRRC_kwDOR"
    data["qodo"][0]["type"] = None  # inline thread record (not a body-embedded type)
    for e in data["qodo"][1:] + data["coderabbit"]:
        e["status"] = "addressed"  # everything else already processed: nothing pending
        e["posted_at"] = "2025-01-01T00:00:00Z"
        e["resolved_at"] = "2025-01-01T00:00:01Z"
    json_path = _write_reviews_json(tmp_path, data)

    result = CliRunner().invoke(reviews, ["address", "--json", str(json_path)])

    assert result.exit_code == 0, result.output
    assert calls == [("post", str(json_path)), ("store", str(json_path))]
    assert "Resuming 1 posted-but-unresolved" in result.output


# ---------------------------------------------------------------------------
# Unposted addressed entries keep their retry file (finding 6)
# ---------------------------------------------------------------------------


def test_cli_keeps_json_when_post_skips_addressed_entry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Post exiting 0 while skipping an entry (no thread id) must not lead to store."""
    calls = _patch_post_store(monkeypatch)

    def skipping_post(path: str) -> None:
        calls.append(("post", path))  # exits 0 but never stamps posted_at

    monkeypatch.setattr("myk_pi_tools.reviews.post.run", skipping_post)
    data = _sample_data()
    data["qodo"][2]["thread_id"] = None  # inline sticky finding, no resolvable thread
    json_path = _write_reviews_json(tmp_path, data)
    replies = _replies_file(tmp_path, ["src/b.py:3|Removed the unused import in abc1234"])

    result = CliRunner().invoke(reviews, ["address", "--json", str(json_path), "--replies", str(replies)])

    assert result.exit_code == 1
    assert ("store", str(json_path)) not in calls
    saved = json.loads(json_path.read_text(encoding="utf-8"))
    assert saved["qodo"][2]["status"] == "addressed"  # reply kept for retry
    assert json_path.exists()


# ---------------------------------------------------------------------------
# Invalid status for Qodo sticky findings rejected before persisting (finding 7)
# ---------------------------------------------------------------------------


def test_apply_replies_sticky_status_validation() -> None:
    """--set not_addressed/failed is rejected for sticky findings (nothing
    changes); 'skipped' is allowed when the reply documents an issue-spec update."""
    data = _sample_data()
    rules = [{"path": "src/b.py", "line": 3, "reply": "not fixing this"}]
    with pytest.raises(AddressError, match="qodo_finding"):
        apply_replies(data, rules, "not_addressed")

    assert data["qodo"][2]["status"] == "pending"  # nothing was modified
    assert data["qodo"][2]["reply"] == ""

    rules = [{"path": "src/b.py", "line": 3, "reply": "Updated the issue spec, see internal #782"}]
    groups = apply_replies(data, rules, "skipped")
    assert len(groups) == 1
    assert data["qodo"][2]["status"] == "skipped"


# ---------------------------------------------------------------------------
# Thread + sticky records with different bodies still pair (finding 8)
# ---------------------------------------------------------------------------


def test_apply_replies_pairs_thread_with_sticky() -> None:
    """Thread bodies carry '<emoji> Type <emoji> Quality' markers after the
    title; sticky bodies are '**Title**' — with mapped or unmapped type phrases,
    and despite a line shift inside the sticky span, they still form one cluster."""
    variants: list[tuple[str, str, int, int, int]] = [
        # (thread body, sticky type, thread line, sticky line, sticky end_line)
        (
            "1\\. New review helpers skip required structured logs 📜 Rule violation ≡ Correctness",
            "qodo_rule_violation",
            107,
            107,
            107,
        ),
        # A marker phrase outside QODO_TYPE_MAP (e.g. 'Skill insight') derives
        # qodo_finding — the same fallback fetch uses for the sticky's type.
        (
            "6\\. Thread pairing test name uses skill hints 📜 Skill insight ✨ Quality",
            "qodo_finding",
            536,
            536,
            536,
        ),
        # A sticky's [line, end_line] span covers its thread's shifted line.
        (
            "1\\. New review helpers skip required structured logs 📜 Rule violation ≡ Correctness",
            "qodo_rule_violation",
            107,
            105,
            110,
        ),
    ]
    for thread_body, sticky_type, thread_line, sticky_line, sticky_end in variants:
        data: dict[str, Any] = {
            "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
            "human": [],
            "qodo": [
                _entry(line=thread_line, body=thread_body, thread_id="T1", type=None),
                _entry(
                    line=sticky_line,
                    end_line=sticky_end,
                    body=f"**{thread_body.split('. ', 1)[1].rsplit(' 📜', 1)[0]}**\n\nDetails.",
                    thread_id=None,
                    type=sticky_type,
                ),
            ],
            "coderabbit": [],
        }
        rules = [{"path": "src/a.py", "line": thread_line, "reply": "Fixed in abc1234"}]
        groups = apply_replies(data, rules, "addressed")

        assert len(groups) == 1, thread_body
        assert len(groups[0]) == 2  # pair grouped despite the differences
        assert all(e["reply"] == "Fixed in abc1234" for e in groups[0])


# ---------------------------------------------------------------------------
# Dedupe key distinguishes finding type and full title (round 2, findings 2-3)
# ---------------------------------------------------------------------------


def test_apply_replies_separates_findings_by_type_and_full_title() -> None:
    """Same path + title but different sticky types are distinct findings; so
    are titles sharing a long prefix but differing after char 80."""
    data: dict[str, Any] = {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(line=10, body="**Fix the parser**\n\nIt crashes.", thread_id=None, type="qodo_bug"),
            _entry(line=12, body="**Fix the parser**\n\nIt crashes.", thread_id=None, type="qodo_finding"),
        ],
        "coderabbit": [],
    }
    rules = [{"path": "src/a.py", "line": 10, "reply": "Fixed in abc1234"}]
    groups = apply_replies(data, rules, "addressed")

    assert len(groups) == 1
    assert data["qodo"][0]["status"] == "addressed"
    assert data["qodo"][1]["status"] == "pending"  # different type: untouched

    prefix = "rename the review helper " * 4  # 100 chars: the titles differ only past char 80
    data = {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(line=10, body=f"**{prefix}for github**", thread_id=None, type="qodo_bug"),
            _entry(line=20, body=f"**{prefix}for storage**", thread_id=None, type="qodo_bug"),
        ],
        "coderabbit": [],
    }
    groups = apply_replies(data, [{"path": "src/a.py", "line": 10, "reply": "Fixed in abc1234"}], "addressed")

    assert len(groups) == 1
    assert data["qodo"][0]["status"] == "addressed"
    assert data["qodo"][1]["status"] == "pending"  # differs only after char 80


# ---------------------------------------------------------------------------
# Location rules are scoped to the rule's line cluster (round 2, finding 4)
# ---------------------------------------------------------------------------


def test_apply_replies_chained_spans_stay_separate_findings() -> None:
    """Chained sticky spans [10,20],[20,30],[30,40] are three findings; a rule
    for line 35 must not touch the line-10 finding."""
    data: dict[str, Any] = {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(line=10, end_line=20, body="**Rename variable x**", thread_id=None),
            _entry(line=20, end_line=30, body="**Rename variable x**", thread_id=None),
            _entry(line=30, end_line=40, body="**Rename variable x**", thread_id=None),
        ],
        "coderabbit": [],
    }
    rules = [{"path": "src/a.py", "line": 35, "reply": "Fixed in abc1234"}]
    groups = apply_replies(data, rules, "addressed")

    assert len(groups) == 1
    assert data["qodo"][0]["status"] == "pending"  # chained overlap is not a pair
    assert data["qodo"][1]["status"] == "pending"
    assert data["qodo"][2]["status"] == "addressed"  # only the span containing 35


# ---------------------------------------------------------------------------
# Ambiguous rules: one rule must not answer multiple distinct findings (finding 9)
# ---------------------------------------------------------------------------


def test_apply_replies_rejects_rule_matching_multiple_findings() -> None:
    """A specific rule matching two distinct findings at one location fails
    cleanly; the wildcard rule is still allowed to answer several."""
    data: dict[str, Any] = {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(body="Fix the loop boundary in parser", thread_id="T1"),
            _entry(body="Rename variable x to y", thread_id="T2"),
        ],
        "coderabbit": [],
    }
    rules = [{"path": "src/a.py", "line": 10, "reply": "one reply for both"}]
    with pytest.raises(AddressError, match="2 distinct findings"):
        apply_replies(data, rules, "addressed")

    assert data["qodo"][0]["status"] == "pending"  # nothing was modified
    assert data["qodo"][1]["status"] == "pending"

    rules = [{"path": None, "line": None, "reply": "all fixed in def5678"}]
    groups = apply_replies(data, rules, "addressed")
    assert len(groups) == 2
    assert all(e["status"] == "addressed" for g in groups for e in g)


# ---------------------------------------------------------------------------
# Sequential status-group runs must not consume the JSON (review-handler
# runs one address call per status group against the same JSON)
# ---------------------------------------------------------------------------


def _status_group_data() -> dict[str, Any]:
    """Two independent findings for two different status groups."""
    return {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(path="src/a.py", line=10, body="Fix the loop boundary", thread_id="T1", type=None),
            _entry(path="src/b.py", line=20, body="Unused import os", thread_id="T2", type=None),
        ],
        "coderabbit": [],
    }


def test_cli_first_status_group_keeps_json_while_pending(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A run covering only group A posts A and keeps the JSON for group B."""
    _patch_post_store(monkeypatch)
    json_path = _write_reviews_json(tmp_path, _status_group_data())
    replies_a = _replies_file(tmp_path, ["src/a.py:10|Fixed the boundary in abc1234"])

    result_a = CliRunner().invoke(
        reviews, ["address", "--json", str(json_path), "--replies", str(replies_a), "--set", "addressed"]
    )

    assert result_a.exit_code == 0, result_a.output
    assert "1 finding(s) still pending — JSON kept" in result_a.output
    # Observables: the JSON survives on disk (not consumed), group A posted,
    # group B untouched.
    assert json_path.exists()
    saved = json.loads(json_path.read_text(encoding="utf-8"))
    assert saved["qodo"][0]["posted_at"]  # group A posted
    assert not saved["qodo"][1].get("posted_at")  # group B still pending
    assert saved["qodo"][1]["status"] == "pending"


# ---------------------------------------------------------------------------
# A sticky spanning two same-titled threads pairs with one (round 4, finding 2)
# ---------------------------------------------------------------------------


def _overlap_data() -> dict[str, Any]:
    """Sticky span [230,250] covering two same-titled threads at 235 and 245."""
    return {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(
                line=235,
                body="1\\. Overlapping threads cannot be addressed 📜 Bug ≡ Correctness",
                thread_id="T1",
                type=None,
            ),
            _entry(
                line=245,
                body="2\\. Overlapping threads cannot be addressed 📜 Bug ≡ Correctness",
                thread_id="T2",
                type=None,
            ),
            _entry(
                line=230,
                end_line=250,
                body="**Overlapping threads cannot be addressed**\n\nThe sticky spans both threads.",
                thread_id=None,
                type="qodo_bug",
            ),
        ],
        "coderabbit": [],
    }


def test_apply_replies_rule_targeting_in_overlap_data() -> None:
    """A rule at the first thread (235) addresses the thread + its paired
    sticky; a rule at the second thread (245) addresses it alone; a rule at
    the sticky's own start line (230) still reaches its pair (round 5, finding 10)."""
    data = _overlap_data()
    groups = apply_replies(data, [{"path": "src/a.py", "line": 235, "reply": "Fixed in abc1234"}], "addressed")
    assert len(groups) == 1
    assert len(groups[0]) == 2  # thread@235 + its paired sticky
    assert data["qodo"][0]["status"] == "addressed"
    assert data["qodo"][2]["status"] == "addressed"  # paired sticky updated
    assert data["qodo"][1]["status"] == "pending"  # second thread untouched

    data = _overlap_data()
    groups = apply_replies(data, [{"path": "src/a.py", "line": 245, "reply": "Fixed in abc1234"}], "addressed")
    assert len(groups) == 1
    assert len(groups[0]) == 1  # thread@245 alone
    assert data["qodo"][1]["status"] == "addressed"
    assert data["qodo"][0]["status"] == "pending"
    assert data["qodo"][2]["status"] == "pending"  # sticky belongs to the first pair

    data = _overlap_data()
    groups = apply_replies(data, [{"path": "src/a.py", "line": 230, "reply": "Fixed in abc1234"}], "addressed")
    assert len(groups) == 1
    assert len(groups[0]) == 2  # the sticky's own cluster: thread@235 + sticky
    assert data["qodo"][0]["status"] == "addressed"
    assert data["qodo"][2]["status"] == "addressed"
    assert data["qodo"][1]["status"] == "pending"  # the other thread untouched


def _two_sticky_two_thread_data() -> dict[str, Any]:
    """Two stickies whose nearest thread is the same one (thread@239), plus a
    second thread at 245 — the greedy closest-thread rule double-pairs both
    stickies onto thread@239 and leaves thread@245 without its sticky."""
    return {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(
                line=245,
                body="1\\. Pairing must stay one-to-one 📜 Bug ≡ Correctness",
                thread_id="T1",
                type=None,
            ),
            _entry(
                line=239,
                body="2\\. Pairing must stay one-to-one 📜 Bug ≡ Correctness",
                thread_id="T2",
                type=None,
            ),
            _entry(
                line=230,
                end_line=250,
                body="**Pairing must stay one-to-one**\n\nThe wide sticky spans both threads.",
                thread_id=None,
                type="qodo_bug",
            ),
            _entry(
                line=238,
                end_line=248,
                body="**Pairing must stay one-to-one**\n\nThe narrow sticky sits nearer thread@239.",
                thread_id=None,
                type="qodo_bug",
            ),
        ],
        "coderabbit": [],
    }


def test_apply_replies_mutual_nearest_pairing() -> None:
    """Two stickies competing for one thread form two distinct pairs: the
    closer sticky wins the contested thread and the displaced sticky pairs
    with the remaining thread (round 5, findings 8-9)."""
    data = _two_sticky_two_thread_data()
    groups = apply_replies(data, [{"path": "src/a.py", "line": 245, "reply": "Fixed in abc1234"}], "addressed")
    assert len(groups) == 1
    assert len(groups[0]) == 2  # thread@245 pairs with the wide sticky only
    assert data["qodo"][0]["status"] == "addressed"
    assert data["qodo"][2]["status"] == "addressed"  # wide sticky: its genuine pair
    assert data["qodo"][1]["status"] == "pending"  # thread@239 keeps its own sticky
    assert data["qodo"][3]["status"] == "pending"

    # A rule for thread@239 — the thread nearest the wide sticky's range
    # start — addresses only that thread and its own sticky.
    data = _two_sticky_two_thread_data()
    groups = apply_replies(data, [{"path": "src/a.py", "line": 239, "reply": "Fixed in abc1234"}], "addressed")
    assert len(groups) == 1
    assert len(groups[0]) == 2  # thread@239 + the narrow sticky
    assert data["qodo"][1]["status"] == "addressed"
    assert data["qodo"][3]["status"] == "addressed"
    assert data["qodo"][0]["status"] == "pending"
    assert data["qodo"][2]["status"] == "pending"  # wide sticky untouched


def test_nested_span_findings_are_addressable_individually() -> None:
    """Nested spans (A ⊇ B, different titles) each match at their own line (issue #945).

    The containing finding matches only its reported line; the inner finding
    stays reachable across its whole span. No path:line existed that could
    target the inner finding alone before this.
    """
    data: dict[str, Any] = {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(body="Upgrades can omit earlier release notes", line=136, end_line=142),
            _entry(body="Reopened What's New loses earlier releases", line=139, end_line=142),
        ],
        "coderabbit": [],
    }
    # A rule inside B's span (139) addresses B alone — A is restricted to its
    # reported line 136.
    rules = [{"path": "src/a.py", "line": 139, "reply": "inner finding fixed"}]
    apply_replies(data, rules, "addressed")
    replied = {e["body"]: e["reply"] for source in ("qodo",) for e in data[source]}
    assert replied["Reopened What's New loses earlier releases"] == "inner finding fixed"
    assert replied["Upgrades can omit earlier release notes"] == ""

    # A rule at A's reported line addresses A alone.
    data2: dict[str, Any] = {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(body="Upgrades can omit earlier release notes", line=136, end_line=142),
            _entry(body="Reopened What's New loses earlier releases", line=139, end_line=142),
        ],
        "coderabbit": [],
    }
    apply_replies(data2, [{"path": "src/a.py", "line": 136, "reply": "outer finding fixed"}], "addressed")
    replied = {e["body"]: e["reply"] for e in data2["qodo"]}
    assert replied["Upgrades can omit earlier release notes"] == "outer finding fixed"
    assert replied["Reopened What's New loses earlier releases"] == ""


def test_equal_span_findings_and_discriminator_targeting() -> None:
    """Equal spans mark both findings own-line — differing reported lines or a
    path:line~fragment discriminator disambiguates (issue #945)."""
    data: dict[str, Any] = {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(body="Alpha issue with the handler", line=10, end_line=20),
            _entry(body="Beta issue with the handler", line=12, end_line=20),
        ],
        "coderabbit": [],
    }
    apply_replies(data, [{"path": "src/a.py", "line": 12, "reply": "beta fixed"}], "addressed")
    replied = {e["body"]: e["reply"] for e in data["qodo"]}
    assert replied["Beta issue with the handler"] == "beta fixed"
    assert replied["Alpha issue with the handler"] == ""

    data = {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(body="Cache never invalidates on rotation", line=10, end_line=10),
            _entry(body="Retries lack backoff on the worker", line=10, end_line=10),
        ],
        "coderabbit": [],
    }
    rules = [{"path": "src/a.py", "line": 10, "disc": "backoff", "reply": "backoff added"}]
    apply_replies(data, rules, "addressed")
    replied = {e["body"]: e["reply"] for e in data["qodo"]}
    assert replied["Retries lack backoff on the worker"] == "backoff added"
    assert replied["Cache never invalidates on rotation"] == ""


def test_file_wildcard_replies_to_every_finding_in_the_file() -> None:
    """path:* is a per-file wildcard: same reply for all findings in the file,
    never flagged ambiguous, and an exact rule outranks it."""
    data: dict[str, Any] = {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(body="First issue with the parser", line=10),
            _entry(body="Second issue with the parser", line=40),
            _entry(path="src/b.py", body="Other file entirely", line=5),
        ],
        "coderabbit": [],
    }
    rules: list[dict[str, Any]] = [
        {"path": "src/a.py", "line": None, "file_wildcard": True, "reply": "file-wide reply"},
        {"path": None, "line": None, "reply": "global fallback"},
    ]
    apply_replies(data, rules, "addressed")
    replied = {(e["path"], e["body"]): e["reply"] for e in data["qodo"]}
    assert replied[("src/a.py", "First issue with the parser")] == "file-wide reply"
    assert replied[("src/a.py", "Second issue with the parser")] == "file-wide reply"
    assert replied[("src/b.py", "Other file entirely")] == "global fallback"

    # An exact rule outranks the per-file wildcard for its finding.
    data2: dict[str, Any] = {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(body="First issue with the parser", line=10),
            _entry(body="Second issue with the parser", line=40),
        ],
        "coderabbit": [],
    }
    rules2: list[dict[str, Any]] = [
        {"path": "src/a.py", "line": None, "file_wildcard": True, "reply": "file-wide reply"},
        {"path": "src/a.py", "line": 10, "disc": None, "reply": "exact reply"},
    ]
    apply_replies(data2, rules2, "addressed")
    replies2 = {e["body"]: e["reply"] for e in data2["qodo"]}
    assert replies2["First issue with the parser"] == "exact reply"
    assert replies2["Second issue with the parser"] == "file-wide reply"


@pytest.mark.parametrize(
    "line",
    [
        "src/a.py:10~|empty discriminator",  # empty fragment after ~
        "src/a.py:*~frag|wildcard with discriminator",  # disc on file wildcard
    ],
)
def test_parse_replies_file_rejects_bad_discriminators(tmp_path: Path, line: str) -> None:
    f = tmp_path / "replies.txt"
    f.write_text(line + "\n", encoding="utf-8")
    with pytest.raises(RepliesFileError):
        parse_replies_file(f)


def test_discriminator_outranks_plain_line_rule() -> None:
    """A disc rule beats a later plain rule for shared-line findings (Qodo 2529b6ce)."""
    data: dict[str, Any] = {
        "metadata": {"owner": "org", "repo": "repo", "pr_number": 42},
        "human": [],
        "qodo": [
            _entry(body="Race: writer finishes before flush", line=10),
            _entry(body="Missing validation on input", line=10),
        ],
        "coderabbit": [],
    }
    rules: list[dict[str, Any]] = [
        {"path": "src/a.py", "line": 10, "disc": "Race", "reply": "targeted reply"},
        {"path": "src/a.py", "line": 10, "reply": "plain reply"},
    ]
    apply_replies(data, rules, "addressed")
    replied: dict[str, Any] = {e["body"]: e["reply"] for e in data["qodo"]}
    assert replied["Race: writer finishes before flush"] == "targeted reply"
    assert replied["Missing validation on input"] == "plain reply"


def test_numbers_answer_findings_with_their_own_status(tmp_path: Path) -> None:
    data = _sample_data()
    data["coderabbit"].append(_entry(path="src/a.py", line=10, body="Other point on the same line", priority="LOW"))
    # Numbers as shown: 1-2 the thread and its sticky twin, 3 the skipped one, 4 b.py, 5-6 CodeRabbit (HIGH first).
    rules = parse_replies_file(_replies_file(tmp_path, ["1|Fixed in abc1234", "4-5 not_addressed|Next release"]))
    with pytest.raises(AddressError, match="3: already answered or skipped"):
        apply_replies(data, parse_replies_file(_replies_file(tmp_path, ["3|x"])), "addressed")
    with pytest.raises(AddressError, match="9: there is no finding"):
        apply_replies(data, parse_replies_file(_replies_file(tmp_path, ["1,9|x"])), "addressed")
    assert not any(e["reply"] for e in data["qodo"]), "a wrong number must not answer the others"
    data["qodo"][2]["type"] = None
    apply_replies(data, rules, "addressed")
    assert [e["status"] for e in data["qodo"]] == ["addressed", "addressed", "not_addressed", "pending"]
    assert [e["status"] for e in data["coderabbit"]] == ["not_addressed", "pending"]


@pytest.mark.parametrize("line", ["1 done|x", "5-2|x", "1-99999999999|x"])
def test_wrong_number_rules_are_rejected(tmp_path: Path, line: str) -> None:
    with pytest.raises(RepliesFileError):
        parse_replies_file(_replies_file(tmp_path, [line]))
