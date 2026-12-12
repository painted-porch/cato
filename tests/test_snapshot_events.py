"""
Unit tests: a snapshot's timeline events belong to that snapshot's tasks.

Marcus writes one line per agent event to ``logs/agent_events/`` in its data
directory. Each line carries ``timestamp``, ``event_type`` and ``data``; the
task and the agent an event is about are inside ``data`` (``data.task_id``,
``data.agent_id`` or ``data.worker_id``).

``Aggregator._build_events`` looked for ``task_id`` and ``agent_id`` at the top
of the line, where they never are. So no event was ever tied to a task or an
agent, no event was ever left out, and every project's snapshot carried every
event on disk: 82,563 events and 26 MB for a 56-task project, none of which
the dashboard's task panel could match to a task.

These tests build one small project in a temporary Marcus folder and check
what its snapshot's events are.
"""

import json
import sqlite3
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import pytest

from cato_src.core.aggregator import Aggregator

pytestmark = pytest.mark.unit

PROJECT_ID = "p1"
WHEN = "2099-01-01T00:00:00+00:00"


def _event(event_type: str, **fields: Any) -> Dict[str, Any]:
    """Return one agent-event line in the shape Marcus writes.

    Parameters
    ----------
    event_type : str
        The event's type, for example ``progress_update``.
    **fields : Any
        ``data`` becomes the line's ``data``; anything else is put at the top
        of the line, as an older Marcus did.
    """
    data = fields.pop("data", {})
    return {"timestamp": WHEN, "event_type": event_type, "data": data, **fields}


EVENTS: List[Dict[str, Any]] = [
    _event("progress_update", data={"task_id": "build", "agent_id": "agent-1"}),
    _event("context_requested", data={"task_id": "build", "worker_id": "agent-2"}),
    _event("progress_update", data={"task_id": "someone-elses-task"}),
    _event("task_request", data={"worker_id": "agent-1"}),
    _event("task_started", task_id="design", agent_id="agent-3"),
]


@pytest.fixture
def aggregator(tmp_path: Path) -> Aggregator:
    """Return an aggregator over a Marcus folder with one project and five events.

    The project has two tasks, ``design`` and ``build``. Of the five events,
    three are about those tasks, one is about a task in another project, and
    one names no task at all.
    """
    root = tmp_path / "marcus"
    state = root / "data" / "marcus_state"
    state.mkdir(parents=True)
    (state / "projects.json").write_text(
        json.dumps({PROJECT_ID: {"id": PROJECT_ID, "name": "Demo", "created_at": WHEN}})
    )
    conn = sqlite3.connect(str(root / "data" / "marcus.db"))
    conn.execute("CREATE TABLE persistence (collection TEXT, key TEXT, data TEXT)")
    conn.execute(
        "CREATE TABLE events (id INTEGER PRIMARY KEY, collection TEXT, key TEXT, "
        "data TEXT)"
    )
    for task_id, depends_on in (("design", []), ("build", ["design"])):
        task = {
            "id": task_id,
            "name": task_id.title(),
            "project_id": PROJECT_ID,
            "status": "todo",
            "dependencies": depends_on,
        }
        conn.execute(
            "INSERT INTO persistence VALUES (?, ?, ?)",
            ("task_metadata", task_id, json.dumps(task)),
        )
    conn.commit()
    conn.close()
    log = root / "data" / "logs" / "agent_events" / "agent_events_20990101.jsonl"
    log.parent.mkdir(parents=True)
    log.write_text("".join(json.dumps(line) + "\n" for line in EVENTS))
    return Aggregator(marcus_root=root)


@pytest.fixture
def events(aggregator: Aggregator) -> List[Tuple[str, Optional[str], Optional[str]]]:
    """Return ``(event_type, task_id, agent_id)`` for each event in the snapshot."""
    snapshot = aggregator.create_snapshot(project_id=PROJECT_ID, view_mode="all")
    return sorted(
        (e.event_type, e.task_id, e.agent_id) for e in snapshot.timeline_events
    )


def test_an_event_is_tied_to_the_task_and_agent_named_in_its_data(
    events: List[Tuple[str, Optional[str], Optional[str]]],
) -> None:
    """``data.task_id`` and ``data.agent_id`` become the event's task and agent."""
    assert ("progress_update", "build", "agent-1") in events


def test_a_worker_id_in_the_data_is_the_events_agent(
    events: List[Tuple[str, Optional[str], Optional[str]]],
) -> None:
    """Marcus names the agent ``worker_id`` on some events; that counts too."""
    assert ("context_requested", "build", "agent-2") in events


def test_an_older_line_with_the_ids_at_the_top_still_counts(
    events: List[Tuple[str, Optional[str], Optional[str]]],
) -> None:
    """A line that carries ``task_id`` and ``agent_id`` at the top is honoured."""
    assert ("task_started", "design", "agent-3") in events


def test_another_projects_event_is_left_out(
    events: List[Tuple[str, Optional[str], Optional[str]]],
) -> None:
    """An event about a task this snapshot does not hold is not in it."""
    assert [e for e in events if e[1] == "someone-elses-task"] == []


def test_an_event_that_names_no_task_is_left_out(
    events: List[Tuple[str, Optional[str], Optional[str]]],
) -> None:
    """An event with no task cannot be placed in a project, so it is not shown."""
    assert [e for e in events if e[0] == "task_request"] == []


def test_the_snapshot_holds_exactly_the_events_about_its_tasks(
    events: List[Tuple[str, Optional[str], Optional[str]]],
) -> None:
    """Three of the five events on disk are about this project's two tasks."""
    assert len(events) == 3
