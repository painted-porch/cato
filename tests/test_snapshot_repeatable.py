"""
Unit tests: asking for the same snapshot again gives the same snapshot.

``Aggregator`` keeps the parsed ``subtasks.json`` in memory between calls so a
snapshot does not re-parse it. The snapshot pipeline then edited those cached
task records in place (timings, parent dependencies), so every later call
started from records the earlier call had already changed. One step, which
hands a parent's dependencies to its first subtask, picks "the subtask with no
dependencies"; after it ran once that subtask had dependencies, so the next
call picked a different subtask and added the edges again. On a real 56-task
project the dependency edges went 95, 107, 117 across three calls.

These tests build one small project in a temporary Marcus folder and hold the
pipeline to this: the answer does not depend on what was asked before.
"""

import json
import sqlite3
from pathlib import Path
from typing import Any, Dict, List

import pytest

from cato_src.core.aggregator import Aggregator

pytestmark = pytest.mark.unit

PROJECT_ID = "p1"


def _write_parents(db_path: Path, tasks: List[Dict[str, Any]]) -> None:
    """Create a ``marcus.db`` holding the given parent tasks.

    Parameters
    ----------
    db_path : Path
        Where to create the SQLite file.
    tasks : List[Dict[str, Any]]
        Parent task records; each is stored under ``task_metadata``.
    """
    conn = sqlite3.connect(str(db_path))
    conn.execute("CREATE TABLE persistence (collection TEXT, key TEXT, data TEXT)")
    conn.execute(
        "CREATE TABLE events (id INTEGER PRIMARY KEY, collection TEXT, key TEXT, "
        "data TEXT)"
    )
    conn.executemany(
        "INSERT INTO persistence VALUES (?, ?, ?)",
        [("task_metadata", t["id"], json.dumps(t)) for t in tasks],
    )
    conn.commit()
    conn.close()


@pytest.fixture
def marcus_root(tmp_path: Path) -> Path:
    """Build a Marcus folder with one project: two parents and three subtasks.

    ``build`` depends on ``design``. ``build`` has three subtasks; two of them
    start with no dependencies, which is the shape that exposed the defect.
    """
    root = tmp_path / "marcus"
    state = root / "data" / "marcus_state"
    state.mkdir(parents=True)
    (state / "projects.json").write_text(
        json.dumps(
            {
                PROJECT_ID: {
                    "id": PROJECT_ID,
                    "name": "Demo",
                    "created_at": "2099-01-01T00:00:00+00:00",
                }
            }
        )
    )
    parent = {"project_id": PROJECT_ID, "status": "todo"}
    _write_parents(
        root / "data" / "marcus.db",
        [
            {**parent, "id": "design", "name": "Design", "dependencies": []},
            {**parent, "id": "build", "name": "Build", "dependencies": ["design"]},
        ],
    )
    subtask = {"parent_task_id": "build", "status": "todo"}
    (state / "subtasks.json").write_text(
        json.dumps(
            {
                "build_sub_1": {**subtask, "id": "build_sub_1", "dependencies": []},
                "build_sub_2": {**subtask, "id": "build_sub_2", "dependencies": []},
                "build_sub_3": {
                    **subtask,
                    "id": "build_sub_3",
                    "dependencies": ["build_sub_1"],
                },
            }
        )
    )
    return root


@pytest.fixture
def aggregator(marcus_root: Path) -> Aggregator:
    """Return one aggregator over the temporary Marcus folder."""
    return Aggregator(marcus_root=marcus_root)


def _dependencies(aggregator: Aggregator, view_mode: Any) -> Dict[str, List[str]]:
    """Build a snapshot and return each task's dependency ids, sorted.

    Parameters
    ----------
    aggregator : Aggregator
        The aggregator under test.
    view_mode : Any
        ``"subtasks"``, ``"parents"`` or ``"all"``.

    Returns
    -------
    Dict[str, List[str]]
        Task id to the sorted ids it depends on.
    """
    snapshot = aggregator.create_snapshot(project_id=PROJECT_ID, view_mode=view_mode)
    return {task.id: sorted(task.dependency_ids) for task in snapshot.tasks}


def test_the_project_fixture_reaches_the_snapshot(aggregator: Aggregator) -> None:
    """The fixture is real: the snapshot holds the subtasks it was given."""
    subtasks = sorted(
        task_id for task_id in _dependencies(aggregator, "all") if "_sub_" in task_id
    )

    assert subtasks == ["build_sub_1", "build_sub_2", "build_sub_3"]


def test_a_second_snapshot_has_the_same_dependencies_as_the_first(
    aggregator: Aggregator,
) -> None:
    """Asking twice for the same view gives the same dependency edges."""
    first = _dependencies(aggregator, "subtasks")

    second = _dependencies(aggregator, "subtasks")

    assert second == first


def test_another_view_in_between_does_not_change_the_answer(
    aggregator: Aggregator,
) -> None:
    """A ``parents`` view asked in between leaves the ``subtasks`` view as it was."""
    first = _dependencies(aggregator, "subtasks")
    _dependencies(aggregator, "parents")

    again = _dependencies(aggregator, "subtasks")

    assert again == first


def test_a_long_lived_aggregator_agrees_with_a_fresh_one(
    aggregator: Aggregator, marcus_root: Path
) -> None:
    """A server that has answered before says what a just-started one says."""
    for _ in range(3):
        _dependencies(aggregator, "all")

    seasoned = _dependencies(aggregator, "all")

    assert seasoned == _dependencies(Aggregator(marcus_root=marcus_root), "all")
