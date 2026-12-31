"""Tests for auto_skip_replied_findings — post-enrichment dedup for Qodo sticky findings."""

from typing import Any

from myk_pi_tools.reviews.fetch import auto_skip_replied_findings


class TestAutoSkipRepliedFindings:
    """Test the post-enrichment auto-skip pass for already-replied Qodo findings."""

    def test_already_replied_no_qodo_response_is_auto_skipped(self) -> None:
        """already_replied=True + _enrichment_checked + no qodo_response → is_auto_skipped=True."""
        findings: list[dict[str, Any]] = [
            {
                "already_replied": True,
                "_enrichment_checked": True,
                "status": "pending",
                "body": "Some finding",
            }
        ]
        count = auto_skip_replied_findings(findings)
        assert count == 1
        assert findings[0]["is_auto_skipped"] is True
        assert findings[0]["status"] == "skipped"
        assert findings[0]["skip_reason"] == "Already replied, Qodo did not push back"

    def test_already_replied_with_qodo_response_remains_actionable(self) -> None:
        """already_replied=True + qodo_response present → stays pending (Qodo pushed back)."""
        findings: list[dict[str, Any]] = [
            {
                "already_replied": True,
                "_enrichment_checked": True,
                "qodo_response": "Still present, not fixed",
                "status": "pending",
                "body": "Some finding",
            }
        ]
        count = auto_skip_replied_findings(findings)
        assert count == 0
        assert not findings[0].get("is_auto_skipped")
        assert findings[0]["status"] == "pending"

    def test_not_already_replied_remains_actionable(self) -> None:
        """No already_replied → stays pending (new finding)."""
        findings: list[dict[str, Any]] = [
            {
                "status": "pending",
                "body": "New finding",
            }
        ]
        count = auto_skip_replied_findings(findings)
        assert count == 0
        assert not findings[0].get("is_auto_skipped")
        assert findings[0]["status"] == "pending"

    def test_non_pending_status_not_skipped(self) -> None:
        """already_replied=True but status is 'addressed' → not re-processed."""
        findings: list[dict[str, Any]] = [
            {
                "already_replied": True,
                "_enrichment_checked": True,
                "status": "addressed",
                "body": "Already addressed",
            }
        ]
        count = auto_skip_replied_findings(findings)
        assert count == 0

    def test_not_enrichment_checked_not_skipped(self) -> None:
        """already_replied=True but no _enrichment_checked → not skipped (enrichment didn't run)."""
        findings: list[dict[str, Any]] = [
            {"already_replied": True, "status": "pending", "body": "Not checked"},
        ]
        count = auto_skip_replied_findings(findings)
        assert count == 0
        assert not findings[0].get("is_auto_skipped")
        assert findings[0]["status"] == "pending"
