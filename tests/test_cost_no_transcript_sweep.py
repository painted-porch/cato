"""
Unit tests: Cato does not read worker transcripts or add rows to the cost ledger.

Cato used to sweep every Claude Code transcript under ``~/.claude/projects/``
each time the Cost tab was open, every 30 seconds, and write a cost row for
each model call it found into Marcus's cost ledger (``costs.db``). It did that
with Marcus's own ``WorkerJSONLIngester``, imported from the Marcus checkout.

Cost now reaches the ledger through Marcus's own tools (kernel contract,
``docs/architecture/kernel-contract.md`` in Marcus, section 7): a worker may
put its calls on ``report_task_progress``, and the software launcher reports
each Claude Code session's totals with ``report_cost`` (Marcus #1116 and
#1120). A reader such as Cato opens the ledger read-only and never writes it
(section 8). A real run on 2026-12-19 showed every session's totals arriving
that way, and Larry then decided that Cato stops writing cost. Marcus issue
#958 moves the transcript reader out of the kernel, which would have broken
this import.

These tests keep the sweep removed, name the two ledger writes Cato can still
make, and name the Marcus modules it still imports. Both lists may only get
shorter.
"""

import ast
from pathlib import Path
from typing import List, Set, Tuple

import pytest

pytestmark = pytest.mark.unit

REPO_ROOT = Path(__file__).resolve().parents[1]
#: Every directory holding code the backend runs.
BACKEND_SOURCES = (REPO_ROOT / "backend", REPO_ROOT / "cato_src")
#: The top-level names a Marcus kernel installs. Importing either is importing
#: kernel code.
MARCUS_PACKAGES = ("src", "marcus_mcp")
#: The Marcus modules the backend still imports, all for the Cost tab. None of
#: them reads a transcript, and all three stay in the kernel when Marcus issue
#: #958 moves the transcript reader out.
STILL_IMPORTED = {
    "src.cost_tracking.cost_aggregator",
    "src.cost_tracking.cost_store",
    "src.cost_tracking.operations",
}
#: The cost routes the dashboard reads.
COST_READ_ROUTES = {
    "/api/cost/projects",
    "/api/cost/projects/unassigned",
    "/api/cost/runs",
    "/api/cost/runs/{run_id}",
    "/api/cost/projects/{project_id}",
    "/api/cost/projects/{project_id}/budget",
    "/api/cost/projects/{project_id}/summary",
    "/api/cost/sessions/{session_id}/turns",
    "/api/cost/operations",
    "/api/cost/prices",
    "/api/cost/prices/history",
    "/api/cost/export/{run_id}",
}
#: The only requests that still change a ledger: a project's budget cap and a
#: model's price.
COST_WRITE_ROUTES = {
    ("put", "/api/cost/projects/{project_id}/budget"),
    ("post", "/api/cost/prices"),
}
#: HTTP methods that only read.
READ_METHODS = {"get", "head", "options"}


@pytest.fixture
def cost_routes() -> Set[Tuple[str, str]]:
    """Return every ``(method, path)`` the app serves under ``/api/cost``.

    The routes come from the app's OpenAPI description, which lists the
    routes of included routers too and has the same shape in every FastAPI
    release.
    """
    from backend.api import app

    return {
        (method, path)
        for path, methods in app.openapi()["paths"].items()
        if path.startswith("/api/cost")
        for method in methods
    }


def _marcus_imports(path: Path) -> List[str]:
    """List the Marcus modules a source file imports, anywhere in the file.

    Parameters
    ----------
    path : Path
        A Python source file.

    Returns
    -------
    List[str]
        Dotted module names under a Marcus package, sorted. Imports inside
        functions, ``try`` blocks and ``if TYPE_CHECKING`` blocks are found
        too.
    """
    found: Set[str] = set()
    for node in ast.walk(ast.parse(path.read_text())):
        names: List[str] = []
        if isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            names = [node.module]
        elif isinstance(node, ast.Import):
            names = [alias.name for alias in node.names]
        found.update(n for n in names if n.split(".")[0] in MARCUS_PACKAGES)
    return sorted(found)


def test_no_route_asks_cato_to_read_transcripts(
    cost_routes: Set[Tuple[str, str]],
) -> None:
    """No cost route has ``ingest`` in its path."""
    ingest_routes = sorted(route for route in cost_routes if "ingest" in route[1])

    assert ingest_routes == []


def test_the_cost_routes_the_dashboard_reads_are_still_served(
    cost_routes: Set[Tuple[str, str]],
) -> None:
    """Removing the sweep removed none of the routes the Cost tab reads."""
    served = {path for method, path in cost_routes if method == "get"}

    assert served == COST_READ_ROUTES


def test_the_only_ledger_writes_left_are_budget_and_prices(
    cost_routes: Set[Tuple[str, str]],
) -> None:
    """Every cost route that is not a read is one of the two named writes."""
    writes = {route for route in cost_routes if route[0] not in READ_METHODS}

    assert writes == COST_WRITE_ROUTES


def test_backend_imports_only_the_named_marcus_modules() -> None:
    """The backend imports the three named Marcus modules and no other."""
    imported: Set[str] = set()
    for directory in BACKEND_SOURCES:
        for path in directory.rglob("*.py"):
            imported.update(_marcus_imports(path))

    assert imported == STILL_IMPORTED
