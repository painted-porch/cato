"""
Tests that Cato reads a Marcus run only through the kernel's door.

Marcus issue #1024 (decided 2026-12-05): the conversation logs and the
agent-event log are part of the kernel contract. From kernel contract 2.1.0
the kernel writes them under its data directory (``data/logs/`` in a
checkout with no ``MARCUS_DATA_DIR``), and section 8 of
``docs/architecture/kernel-contract.md`` names them. Runs made by an older
kernel keep them in ``<checkout>/logs/``, so Cato reads both.

Cato also used to import Marcus's own ``ProjectHistoryPersistence`` and
replace one of its methods at run time; it now reads decisions and artifacts
from ``project_history/<project_id>/decisions.json`` and ``artifacts.json``,
which section 8 names, and imports no Marcus code at all.
"""

import json
import re
from pathlib import Path
from typing import Any, Dict, List

from cato_src.core.aggregator import Aggregator


def _root(tmp_path: Path) -> Path:
    root = tmp_path / "marcus"
    (root / "data" / "marcus_state").mkdir(parents=True)
    return root


def _write_lines(path: Path, lines: List[Dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(line) + "\n" for line in lines))


def _message(text: str) -> Dict[str, Any]:
    return {
        "timestamp": "2099-01-01T00:00:00+00:00",
        "conversation_type": "worker_to_pm",
        "worker_id": "agent-1",
        "message": text,
        "metadata": {"project_id": "p1", "task_id": "t1"},
    }


class TestLogsAreReadFromTheDataDirectory:
    """Logs written by kernel 2.1.0 and later live under ``data/logs/``."""

    def test_conversation_logs_under_data_logs_are_read(self, tmp_path: Path) -> None:
        """A message in ``data/logs/conversations`` reaches Cato."""
        root = _root(tmp_path)
        _write_lines(
            root
            / "data"
            / "logs"
            / "conversations"
            / "conversations_20990101_000000.jsonl",
            [_message("in the data directory")],
        )

        messages = Aggregator(marcus_roots=[root])._load_messages()

        assert [m["message"] for m in messages] == ["in the data directory"]

    def test_conversation_logs_of_an_older_run_are_still_read(
        self, tmp_path: Path
    ) -> None:
        """A run before 2.1.0 wrote its logs to ``<checkout>/logs``."""
        root = _root(tmp_path)
        _write_lines(
            root / "logs" / "conversations" / "conversations_20990101_000000.jsonl",
            [_message("in the checkout")],
        )
        _write_lines(
            root
            / "data"
            / "logs"
            / "conversations"
            / "conversations_20990102_000000.jsonl",
            [_message("in the data directory")],
        )

        messages = Aggregator(marcus_roots=[root])._load_messages()

        assert sorted(m["message"] for m in messages) == [
            "in the checkout",
            "in the data directory",
        ]

    def test_agent_events_under_data_logs_are_read(self, tmp_path: Path) -> None:
        """An event in ``data/logs/agent_events`` reaches Cato."""
        root = _root(tmp_path)
        _write_lines(
            root / "data" / "logs" / "agent_events" / "agent_events_20990101.jsonl",
            [
                {
                    "timestamp": "2099-01-01T00:00:00+00:00",
                    "event_type": "task_request",
                    "data": {"worker_id": "agent-1"},
                }
            ],
        )

        events = Aggregator(marcus_roots=[root])._load_events()

        assert [e["event_type"] for e in events] == ["task_request"]


class TestNoMarcusCodeIsImported:
    """Cato reads files the kernel contract names; it imports no Marcus module."""

    def test_cato_imports_no_marcus_module(self) -> None:
        """No ``from src.`` or ``import src.`` anywhere in ``cato_src``."""
        source = Path(__file__).parents[1] / "cato_src"
        pattern = re.compile(r"^\s*(from|import)\s+src(\.|\s)", re.MULTILINE)

        offenders = sorted(
            str(path.relative_to(source))
            for path in source.rglob("*.py")
            if pattern.search(path.read_text())
        )

        assert not offenders, f"these import Marcus code: {offenders}"

    def test_decisions_are_read_from_the_project_history_file(
        self, tmp_path: Path
    ) -> None:
        """``project_history/<project_id>/decisions.json`` is the record."""
        root = _root(tmp_path)
        history = root / "data" / "project_history" / "p1"
        history.mkdir(parents=True)
        (history / "decisions.json").write_text(
            json.dumps({"decisions": [{"decision_id": "d1", "what": "chose X"}]})
        )

        decisions = Aggregator(marcus_roots=[root])._load_decisions(project_id="p1")

        assert [d["decision_id"] for d in decisions] == ["d1"]
