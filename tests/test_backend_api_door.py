"""
Unit tests: Cato's main API module imports no Marcus code and serves no dead routes.

``backend/api.py`` used to import three of Marcus's analysis modules and its
project registry to serve six ``/api/historical/*`` endpoints. One of those
modules, ``src/analysis/post_project_analyzer.py``, left Marcus on 2025-12-14.
From then on the import failed at every start, the backend logged an error
with a traceback, the six endpoints answered 503, and the dashboard never
called them. They are removed; these tests keep them removed and make sure the
routes the dashboard does call are still served.
"""

import ast
import os
import subprocess  # nosec B404 - the test starts this repository's own module
import sys
from pathlib import Path
from typing import List, Set

import pytest

pytestmark = pytest.mark.unit

REPO_ROOT = Path(__file__).resolve().parents[1]
API_PATH = REPO_ROOT / "backend" / "api.py"
#: The top-level names a Marcus kernel installs. Importing either is importing
#: kernel code.
MARCUS_PACKAGES = ("src", "marcus_mcp")
#: Every route the dashboard's own code calls on this module (the cost routes
#: live in ``backend/cost_routes.py`` and have their own tests).
DASHBOARD_ROUTES = {
    "/health",
    "/api/projects",
    "/api/settings",
    "/api/snapshot",
    "/api/export",
    "/api/artifacts/{artifact_id}/content",
    "/api/tasks/{task_id}/conversation",
}


@pytest.fixture
def served_paths() -> Set[str]:
    """Return the path of every route the FastAPI app serves.

    The paths come from the app's OpenAPI description, which lists the
    routes of included routers too and has the same shape in every FastAPI
    release.
    """
    from backend.api import app

    return set(app.openapi()["paths"])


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
        functions and ``try`` blocks are found too.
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


def test_api_module_imports_no_marcus_package() -> None:
    """``backend/api.py`` imports nothing from Marcus's own packages."""
    assert _marcus_imports(API_PATH) == []


def test_app_serves_no_historical_route(served_paths: Set[str]) -> None:
    """No ``/api/historical/*`` route is left to answer 503."""
    historical = sorted(p for p in served_paths if p.startswith("/api/historical"))

    assert historical == []


def test_app_serves_every_route_the_dashboard_calls(served_paths: Set[str]) -> None:
    """Removing the dead routes took none of the live ones with it."""
    assert sorted(DASHBOARD_ROUTES - served_paths) == []


@pytest.mark.slow
def test_starting_the_api_says_nothing_about_historical_analysis(
    tmp_path: Path,
) -> None:
    """Importing the API in a fresh interpreter logs no historical-mode line.

    Before the removal every start logged ``Historical analysis mode
    disabled`` at ERROR level with a traceback. A fresh interpreter is used
    because the log lines are written while the module is imported.
    """
    marcus_root = tmp_path / "marcus"
    (marcus_root / "data").mkdir(parents=True)
    (marcus_root / "src").mkdir()
    env = dict(os.environ, MARCUS_ROOT=str(marcus_root), PYTHONPATH=str(REPO_ROOT))

    result = subprocess.run(  # nosec B603 - fixed arguments, no shell
        [sys.executable, "-c", "import backend.api"],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )

    assert (result.returncode, "istorical analysis" in result.stderr) == (0, False)
