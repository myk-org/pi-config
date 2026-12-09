"""Tests for the memory module."""

import hashlib
import json
import sqlite3
from pathlib import Path

import pytest
from click.testing import CliRunner

from myk_pi_tools.memory.commands import memory
from myk_pi_tools.memory.store import (
    MemoryFile,
    _entry_hash,
    _read_latest_jsonl_dict,
)


@pytest.fixture
def memory_file(tmp_path: Path) -> MemoryFile:
    """Create a MemoryFile with a temporary topics directory."""
    topics_dir = tmp_path / "topics"
    return MemoryFile(file_path=topics_dir)


class TestMemoryFile:
    def test_creates_topic_dirs_on_read(self, tmp_path: Path) -> None:
        topics_dir = tmp_path / "sub" / "dir" / "topics"
        mem = MemoryFile(file_path=topics_dir)
        content = mem.read()
        assert topics_dir.exists()
        assert topics_dir.is_dir()
        assert content == ""


class TestAddPinned:
    def test_add_pinned_routes_to_topic_files(self, memory_file: MemoryFile) -> None:
        memory_file.add_pinned("lesson", "First lesson")
        memory_file.add_pinned("lesson", "Second lesson")
        memory_file.add_pinned("preference", "Never merge without asking")
        lessons = (memory_file.file_path / "lessons.md").read_text()
        prefs = (memory_file.file_path / "preferences.md").read_text()
        assert "# Lessons" in lessons
        assert "- [lesson] First lesson *(pinned)*" in lessons
        assert "- [lesson] Second lesson *(pinned)*" in lessons
        assert "- [preference] Never merge without asking *(pinned)*" in prefs


class TestAddLearned:
    def test_add_learned_routes_to_topic_files_unpinned(self, memory_file: MemoryFile) -> None:
        memory_file.add_learned("lesson", "Cache mounts need uid")
        memory_file.add_learned("mistake", "Used sleep for polling")
        lessons = (memory_file.file_path / "lessons.md").read_text()
        mistakes = (memory_file.file_path / "mistakes.md").read_text()
        assert "# Lessons" in lessons
        assert "- [lesson] Cache mounts need uid" in lessons
        assert "- [mistake] Used sleep for polling" in mistakes
        assert "*(pinned)*" not in lessons


class TestMixedEntries:
    def test_read_merges_and_sorts_all_topics(self, memory_file: MemoryFile) -> None:
        memory_file.add_pinned("lesson", "Pinned entry")
        memory_file.add_learned("lesson", "Learned entry")
        memory_file.add_learned("mistake", "A mistake")
        content = (memory_file.file_path / "lessons.md").read_text()
        assert "- [lesson] Pinned entry *(pinned)*" in content
        assert "- [lesson] Learned entry" in content
        merged = memory_file.read()
        assert "Pinned entry" in merged
        assert "A mistake" in merged
        # lessons.md comes before mistakes.md alphabetically.
        assert merged.index("Learned entry") < merged.index("A mistake")


class TestForget:
    def test_forget_removes_only_the_targeted_entry(self, memory_file: MemoryFile) -> None:
        memory_file.add_learned("lesson", "Keep this")
        memory_file.add_learned("lesson", "Remove this")
        memory_file.add_pinned("preference", "Always use uv")
        assert memory_file.forget("lesson", "Remove this") is True
        assert memory_file.forget("preference", "Always use uv") is True
        content = (memory_file.file_path / "lessons.md").read_text()
        assert "Keep this" in content
        assert "Remove this" not in content
        assert "Always use uv" not in (memory_file.file_path / "preferences.md").read_text()

    def test_forget_missing_entry_or_topic_file_returns_false(self, memory_file: MemoryFile) -> None:
        memory_file.add_learned("lesson", "Existing lesson")
        assert memory_file.forget("lesson", "Does not exist") is False
        assert memory_file.forget("other-topic", "No topic file") is False

    def test_forget_cleans_scores_state(self, memory_file: MemoryFile) -> None:
        # Without a scores file, forget still works.
        memory_file.add_learned("lesson", "Some lesson")
        scores_path = memory_file.file_path.parent / "memory-scores.json"
        assert not scores_path.exists()
        assert memory_file.forget("lesson", "Some lesson") is True

        # With one, the entry's score row is removed.
        memory_file.add_learned("lesson", "Another lesson")
        line = "- [lesson] Another lesson"
        scores_path.write_text(
            json.dumps({"entries": {_entry_hash(line): {"class": "lesson", "score": 1.0}}}),
            encoding="utf-8",
        )
        assert memory_file.forget("lesson", "Another lesson") is True
        updated = json.loads(scores_path.read_text())
        assert _entry_hash(line) not in updated["entries"]


class TestMigration:
    def _create_test_db(self, db_path: Path) -> None:
        """Create a test SQLite memory DB."""
        conn = sqlite3.connect(str(db_path))
        conn.execute(
            "CREATE TABLE memories ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT,"
            "date TEXT NOT NULL,"
            "category TEXT NOT NULL,"
            "summary TEXT NOT NULL,"
            "sentiment TEXT DEFAULT 'neutral',"
            "details TEXT,"
            "tags TEXT,"
            "recall_count INTEGER DEFAULT 0,"
            "last_recalled TEXT"
            ")"
        )
        conn.execute(
            "INSERT INTO memories (date, category, summary) VALUES ('2026-01-01 00:00:00', 'lesson', 'Test lesson one')"
        )
        conn.execute(
            "INSERT INTO memories (date, category, summary) VALUES "
            "('2026-01-02 00:00:00', 'preference', 'Test preference')"
        )
        conn.execute(
            "INSERT INTO memories (date, category, summary) VALUES ('2026-01-03 00:00:00', 'mistake', 'Test mistake')"
        )
        conn.commit()
        conn.close()

    def test_migrate_groups_entries_and_removes_legacy_files(self, tmp_path: Path) -> None:
        memory_dir = tmp_path / "memory"
        memory_dir.mkdir(parents=True)
        db_path = memory_dir / "memories.db"
        conn = sqlite3.connect(str(db_path))
        conn.execute("CREATE TABLE memories (id INTEGER PRIMARY KEY, date TEXT, category TEXT, summary TEXT)")
        rows = [
            ("2026-01-01 00:00:00", "lesson", "First lesson"),
            ("2026-01-02 00:00:00", "preference", "First preference"),
            ("2026-01-03 00:00:00", "lesson", "Second lesson"),
            ("2026-01-04 00:00:00", "preference", "Second preference"),
            ("2026-01-05 00:00:00", "mistake", "Only mistake"),
        ]
        conn.executemany("INSERT INTO memories (date, category, summary) VALUES (?, ?, ?)", rows)
        conn.commit()
        conn.close()
        # Legacy dreams files next to the DB are removed with it.
        (memory_dir / "dreams.md").write_text("old dreams")
        (memory_dir / "dreams.lock").write_text("")

        topics_dir = memory_dir / "topics"
        mem = MemoryFile(file_path=topics_dir)
        count = mem.migrate_from_db()

        assert count == 5
        assert (topics_dir / "lessons.md").read_text(encoding="utf-8") == (
            "# Lessons\n- [lesson] First lesson\n- [lesson] Second lesson\n"
        )
        assert (topics_dir / "preferences.md").read_text(encoding="utf-8") == (
            "# Preferences\n- [preference] First preference\n- [preference] Second preference\n"
        )
        assert (topics_dir / "mistakes.md").read_text(encoding="utf-8") == ("# Mistakes\n- [mistake] Only mistake\n")
        assert not db_path.exists()
        assert not (memory_dir / "dreams.md").exists()
        assert not (memory_dir / "dreams.lock").exists()
        # Idempotent: a second call finds no DB and migrates nothing.
        assert mem.migrate_from_db() == 0

    def test_migrate_without_usable_db_is_a_no_op(self, tmp_path: Path) -> None:
        # No DB at all.
        mem = MemoryFile(file_path=tmp_path / "a" / "topics")
        assert mem.migrate_from_db() == 0

        # An empty DB is deleted, nothing is migrated.
        memory_dir = tmp_path / "b"
        memory_dir.mkdir()
        db_path = memory_dir / "memories.db"
        conn = sqlite3.connect(str(db_path))
        conn.execute("CREATE TABLE memories (id INTEGER PRIMARY KEY, date TEXT, category TEXT, summary TEXT)")
        conn.commit()
        conn.close()
        mem = MemoryFile(file_path=memory_dir / "topics")
        assert mem.migrate_from_db() == 0
        assert not db_path.exists()

    def test_migrate_strips_trailing_whitespace_between_entries(self, tmp_path: Path) -> None:
        memory_dir = tmp_path / "migrated" / "memory"
        memory_dir.mkdir(parents=True)
        db_path = memory_dir / "memories.db"
        conn = sqlite3.connect(str(db_path))
        conn.execute("CREATE TABLE memories (id INTEGER PRIMARY KEY, date TEXT, category TEXT, summary TEXT)")
        rows = [
            ("2026-01-01 00:00:00", "lesson", "First lesson\n"),
            ("2026-01-02 00:00:00", "lesson", "Second lesson  \n\n"),
            ("2026-01-03 00:00:00", "lesson", "Third lesson"),
        ]
        conn.executemany("INSERT INTO memories (date, category, summary) VALUES (?, ?, ?)", rows)
        conn.commit()
        conn.close()

        migrated_topics = memory_dir / "topics"
        migrated_mem = MemoryFile(file_path=migrated_topics)
        count = migrated_mem.migrate_from_db()

        seq_topics = tmp_path / "sequential" / "topics"
        seq_mem = MemoryFile(file_path=seq_topics)
        for _date, category, summary in rows:
            seq_mem.add_learned(category, summary)

        migrated_text = (migrated_topics / "lessons.md").read_text(encoding="utf-8")
        assert count == 3
        assert "\n\n" not in migrated_text
        assert migrated_text == (seq_topics / "lessons.md").read_text(encoding="utf-8")


class TestMemoryStatus:
    def test_status_reports_code_tier_counts(self, tmp_path: Path) -> None:
        topics_dir = tmp_path / "memory" / "topics"
        topics_dir.mkdir(parents=True)
        (topics_dir / "lessons.md").write_text(
            "# Lessons\n\n- [lesson] Never use `git add .`\n",
            encoding="utf-8",
        )
        hash_key = _entry_hash("- [lesson] Never use `git add .`")
        scores = {
            "entries": {
                hash_key: {
                    "class": "lesson",
                    "score": 2,
                    "evidenceCount": 3,
                    "cue": "explicit",
                    "firstSeen": "2026-07-17T00:00:00Z",
                    "lastReinforced": "2026-07-17T00:00:00Z",
                    "userState": "auto",
                    "lifecycle": "active",
                    "trigger": "bash_contains git add .",
                    "action": "block",
                }
            },
            "lastRebuild": "2026-07-17T00:00:00Z",
        }
        (tmp_path / "memory" / "memory-scores.json").write_text(
            json.dumps(scores),
            encoding="utf-8",
        )
        (tmp_path / "memory" / "promotions.md").write_text(
            "### abc\n- status: proposed\n",
            encoding="utf-8",
        )

        runner = CliRunner()
        result = runner.invoke(memory, ["--file-path", str(topics_dir), "status"])
        assert result.exit_code == 0, result.output
        assert "injected (topic lines): 1" in result.output
        assert "code-tier (enforced scores): 1" in result.output
        assert "promotion candidates (proposed): 1" in result.output
        assert "bash_contains git add ." in result.output

    def test_status_prefers_sqlite_state_db_over_stale_legacy_json(self, tmp_path: Path) -> None:
        topics_dir = tmp_path / "memory" / "topics"
        topics_dir.mkdir(parents=True)
        (topics_dir / "lessons.md").write_text(
            "# Lessons\n\n- [lesson] Never force push\n",
            encoding="utf-8",
        )
        # Stale legacy memory-scores.json still on disk with an old rule
        (tmp_path / "memory" / "memory-scores.json").write_text(
            json.dumps({
                "entries": {
                    "stale": {
                        "class": "lesson",
                        "trigger": "bash_contains legacy-stale-cmd",
                        "action": "block",
                    }
                }
            }),
            encoding="utf-8",
        )
        # Current SQLite state.db holds the updated post-migration rule
        data_dir = tmp_path / "data"
        data_dir.mkdir(parents=True)
        conn = sqlite3.connect(str(data_dir / "state.db"))
        conn.execute(
            "CREATE TABLE kv_state ("
            "store_key TEXT PRIMARY KEY, payload TEXT NOT NULL, "
            "revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL)"
        )
        conn.execute(
            "INSERT INTO kv_state (store_key, payload, revision, updated_at) VALUES (?, ?, 2, ?)",
            (
                "memory-scoring",
                json.dumps({
                    "entries": {
                        "fresh": {
                            "class": "lesson",
                            "trigger": "bash_contains git push --force",
                            "action": "block",
                        }
                    }
                }),
                "2026-07-18T00:00:00Z",
            ),
        )
        conn.commit()
        conn.close()

        runner = CliRunner()
        result = runner.invoke(memory, ["--file-path", str(topics_dir), "status"])
        assert result.exit_code == 0, result.output
        assert "code-tier (enforced scores): 1" in result.output
        assert "bash_contains git push --force" in result.output
        assert "legacy-stale-cmd" not in result.output

    def test_status_fails_instead_of_falling_back_to_legacy_when_state_db_corrupt(self, tmp_path: Path) -> None:
        topics_dir = tmp_path / "memory" / "topics"
        topics_dir.mkdir(parents=True)
        (topics_dir / "lessons.md").write_text("# Lessons\n", encoding="utf-8")
        # Stale legacy file on disk
        (tmp_path / "memory" / "memory-scores.json").write_text(
            json.dumps({
                "entries": {
                    "stale": {
                        "class": "lesson",
                        "trigger": "bash_contains legacy-stale-cmd",
                        "action": "block",
                    }
                }
            }),
            encoding="utf-8",
        )
        # Corrupt state.db must fail loudly rather than presenting stale legacy entries
        data_dir = tmp_path / "data"
        data_dir.mkdir(parents=True)
        (data_dir / "state.db").write_text("NOT A SQLITE DATABASE", encoding="utf-8")

        runner = CliRunner()
        result = runner.invoke(memory, ["--file-path", str(topics_dir), "status"])
        assert result.exit_code != 0
        assert "Failed to read memory-scoring" in result.output
        assert "legacy-stale-cmd" not in result.output


class TestEntryHashParity:
    """Issue #915: the Python CLI must agree with the TypeScript hash (SHA-256, 16 hex)."""

    def test_entry_hash_is_sha256_16_not_legacy_fnv(self) -> None:
        line = "- [lesson] Never use `git add .`"
        expected = hashlib.sha256(line.encode("utf-8")).hexdigest()[:16]
        assert _entry_hash(line) == expected
        # Legacy FNV-1a was 8 hex chars — must not collide with the new scheme.
        assert len(_entry_hash("- [lesson] Keep tests fast")) == 16

    def test_forget_removes_marker_variants(self, memory_file: MemoryFile) -> None:
        """forget() matches enforced/pinned/id marker combinations (issue #915)."""
        topics_dir = memory_file.file_path
        topics_dir.mkdir(parents=True, exist_ok=True)
        (topics_dir / "lessons.md").write_text(
            "# Lessons\n\n- [lesson] Never force-push *(enforced)* {#deadbeef}\n",
            encoding="utf-8",
        )
        assert memory_file.forget("lesson", "Never force-push") is True
        assert "Never force-push" not in (topics_dir / "lessons.md").read_text()


class TestReadLatestJsonlDict:
    @pytest.mark.parametrize(
        ("content", "expected"),
        [
            (b"", None),
            ('{"a": 1}\n{"a": 2}\n\n\n', {"a": 2}),
            ('{"a": 1}\n{"a": 2}\n   \n\t\n', {"a": 2}),
            ('{"valid": true}\n{not valid json\n{"broken":\n', {"valid": True}),
            ('{"valid": true}\n[1, 2, 3]\n"just-a-string"\n42\n', {"valid": True}),
        ],
    )
    def test_ignores_trailing_noise_lines(
        self, tmp_path: Path, content: bytes | str, expected: dict[str, object] | None
    ) -> None:
        jsonl_path = tmp_path / "scores.jsonl"
        jsonl_path.write_bytes(content.encode("utf-8") if isinstance(content, str) else content)
        assert _read_latest_jsonl_dict(jsonl_path) == expected

    @pytest.mark.parametrize(
        ("payload", "chunk_size"),
        [
            ({"entries": {"big": "x" * 200}}, 16),
            ({"entries": {"k1": "🚀 café 日本語 — αβγ"}}, 7),
        ],
    )
    def test_handles_lines_larger_or_split_across_chunk_boundaries(
        self, tmp_path: Path, payload: dict[str, object], chunk_size: int
    ) -> None:
        jsonl_path = tmp_path / "scores.jsonl"
        jsonl_path.write_text(
            '{"entries": {"old": "prev"}}\n' + json.dumps(payload, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        assert _read_latest_jsonl_dict(jsonl_path, chunk_size=chunk_size) == payload

    @staticmethod
    def _seed_forget_jsonl(
        memory_file: MemoryFile, note: str, suffix: str = "\n"
    ) -> tuple[str, Path, dict[str, object]]:
        memory_file.add_learned("lesson", "Target rule")
        h = _entry_hash("- [lesson] Target rule")
        jsonl_path = memory_file.file_path.parent / "memory-scores.jsonl"
        state: dict[str, object] = {
            "entries": {
                h: {"class": "lesson", "score": 2.0},
                "keep": {"note": note},
            }
        }
        jsonl_path.write_text(
            json.dumps(state, ensure_ascii=False) + suffix,
            encoding="utf-8",
        )
        return h, jsonl_path, state

    @pytest.mark.parametrize(
        ("note", "suffix"),
        [
            ("plain note", '\n\n   \n[1,2,3]\n{"broken":\n'),
            ("x" * 80000, "\n"),
            ("🚀 café 日本語 — αβγ", "\n"),
        ],
    )
    def test_forget_preserves_the_rest_of_the_jsonl_state(
        self, memory_file: MemoryFile, note: str, suffix: str
    ) -> None:
        h, jsonl_path, state = self._seed_forget_jsonl(memory_file, note, suffix)

        assert memory_file.forget("lesson", "Target rule") is True
        latest = _read_latest_jsonl_dict(jsonl_path)
        assert latest is not None
        assert h not in latest["entries"]
        assert latest["entries"]["keep"] == state["entries"]["keep"]  # type: ignore[index]

    def test_forget_cleans_sqlite_state_db(self, memory_file: MemoryFile) -> None:
        memory_file.add_learned("lesson", "SQLite target rule")
        h = _entry_hash("- [lesson] SQLite target rule")
        data_dir = memory_file.file_path.parent.parent / "data"
        data_dir.mkdir(parents=True, exist_ok=True)
        db_path = data_dir / "state.db"

        conn = sqlite3.connect(str(db_path))
        conn.execute(
            "CREATE TABLE kv_state ("
            "store_key TEXT PRIMARY KEY, payload TEXT NOT NULL, "
            "revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL)"
        )
        conn.execute(
            "INSERT INTO kv_state (store_key, payload, revision, updated_at) VALUES (?, ?, 1, ?)",
            (
                "memory-scoring",
                json.dumps({"entries": {h: {"class": "lesson", "score": 2.0}, "keep": {"class": "lesson"}}}),
                "2026-01-01T00:00:00Z",
            ),
        )
        conn.commit()
        conn.close()

        assert memory_file.forget("lesson", "SQLite target rule") is True

        conn = sqlite3.connect(str(db_path))
        row = conn.execute("SELECT payload, revision FROM kv_state WHERE store_key = 'memory-scoring'").fetchone()
        conn.close()
        assert row is not None
        payload = json.loads(row[0])
        assert h not in payload["entries"]
        assert "keep" in payload["entries"]
        assert row[1] == 2
