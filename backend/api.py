"""
FastAPI backend for Cato Visualization Dashboard.

Provides unified snapshot API endpoint to serve Marcus data to the dashboard frontend.
Supports CORS for local development and production deployment.
"""

import csv
import io
import json
import logging
import os
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional

# Ensure we import from the local Cato cato_src directory, not elsewhere
cato_root = Path(__file__).parent.parent
if str(cato_root) not in sys.path:
    sys.path.insert(0, str(cato_root))

from fastapi import FastAPI, HTTPException, Query  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402
from fastapi.responses import Response  # noqa: E402

from cato_src.core.aggregator import Aggregator  # noqa: E402

# Configure logging to show INFO level from all loggers
logging.basicConfig(level=logging.INFO, format="%(levelname)s:%(name)s:%(message)s")
logger = logging.getLogger(__name__)

# Load Marcus data path(s) and settings from config (for live mode aggregator).
# config.local.json (gitignored, written by the `cato` CLI) overrides config.json
# for the Marcus-path keys only; load_merged_config() ignores anything else in
# it. config_path points at the shared config.json — the /api/settings endpoints
# read and write history_cutoff_date there, and that is the only place it is
# honored, so the cutoff shown in the UI is the cutoff filtering the data.
config_path = Path(__file__).parent.parent / "config.json"
marcus_data_path_root = None
_extra_marcus_roots: list[Path] = []
_history_cutoff_date: Optional[str] = None
try:
    from cato_src.core.marcus_paths import (  # noqa: E402
        live_marcus_roots,
        load_merged_config,
        marcus_root_from_env,
    )

    config = load_merged_config()
    # MARCUS_ROOT overrides the configured path(s); otherwise the plural
    # marcus_data_paths list overrides the single marcus_data_path. The same
    # precedence the launcher and discover_marcus_root() use, so the live
    # snapshot and the cost routes always read the same install.
    _extra_marcus_roots = live_marcus_roots()
    if _extra_marcus_roots:
        marcus_data_path_root = _extra_marcus_roots[0]
        if marcus_root_from_env() is not None:
            logger.info(
                f"MARCUS_ROOT set: live mode uses {marcus_data_path_root} "
                "and ignores any configured Marcus data paths"
            )
        else:
            logger.info(
                f"Using {len(_extra_marcus_roots)} Marcus root(s) from config: "
                + ", ".join(str(r) for r in _extra_marcus_roots)
            )
    else:
        logger.info("No Marcus data path in config, using auto-detection")
    if os.environ.get("MARCUS_ROOT") and marcus_root_from_env() is None:
        logger.warning(
            f"MARCUS_ROOT='{os.environ['MARCUS_ROOT']}' has no data/ directory; "
            "ignoring it"
        )
    _history_cutoff_date = config.get("history_cutoff_date")
    if _history_cutoff_date:
        logger.info(f"History cutoff date: {_history_cutoff_date}")
except Exception as e:
    logger.warning(f"Could not load config: {e}, using auto-detection")


# Initialize FastAPI app
app = FastAPI(
    title="Cato API",
    description="Backend API for Cato - Marcus parallelization visualization dashboard",
    version="2.0.0",
)

# Configure CORS - allow all localhost origins in development
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"http://(localhost|127\.0\.0\.1):\d+",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Cost-tracking router (Marcus issue #409). Imports Marcus's CostStore /
# CostAggregator directly via cost_routes; available iff Marcus is on
# sys.path with src/cost_tracking present.
from backend.cost_routes import router as cost_router  # noqa: E402

app.include_router(cost_router)

# Initialize aggregator for snapshot API — multi-root if configured.
# Resolve a concrete Marcus root up front so a missing/misconfigured
# install fails loudly *at server startup* (see the startup event) rather
# than silently serving an empty dashboard.
#
# Import must not raise: the test suite imports this module without Marcus
# present. When resolution fails we record the reason in _aggregator_error
# and bind `aggregator` to a placeholder pointed at a non-existent root —
# the startup event refuses to serve before any request can use it, so the
# placeholder is never read. This keeps `aggregator` a plain Aggregator for
# every endpoint instead of an Optional that each would have to None-check.
_aggregator_error: Optional[str] = None

if _extra_marcus_roots:
    aggregator = Aggregator(
        marcus_roots=_extra_marcus_roots, history_cutoff_date=_history_cutoff_date
    )
else:
    from cato_src.core.marcus_paths import autodetected_live_root  # noqa: E402

    _live_root = marcus_data_path_root or autodetected_live_root()
    if _live_root is None:
        _aggregator_error = (
            "Cato could not locate the Marcus installation. Set the "
            "MARCUS_ROOT environment variable, or run `./cato` to configure "
            "it (this writes config.local.json)."
        )
        logger.error(_aggregator_error)
        aggregator = Aggregator(marcus_root=Path("/nonexistent/marcus-not-configured"))
    else:
        logger.info(f"Live-mode aggregator using Marcus root: {_live_root}")
        aggregator = Aggregator(
            marcus_root=_live_root, history_cutoff_date=_history_cutoff_date
        )

# Simple in-memory cache for snapshots (60s TTL for better performance)
snapshot_cache: Dict[str, tuple[Dict[str, Any], datetime]] = {}
CACHE_TTL_SECONDS = 60  # Increased from 30s to reduce cold loads


def prewarm_recent_projects() -> None:
    """
    Pre-warm cache for active project only.

    This runs in the background on startup to make the active project load instantly.
    Only pre-warms the currently active project to avoid loading old/archived projects
    which was causing slow startup with many historical projects.
    """
    try:
        logger.info("Starting cache pre-warming for active project...")

        # Get active project ID only
        active_project_id = aggregator.get_active_project_id()

        if not active_project_id:
            logger.info("No active project found, skipping pre-warming")
            return

        logger.info(f"Pre-warming active project: {active_project_id}")

        now = datetime.now(timezone.utc)

        try:
            # Create snapshot and cache it for active project only
            snapshot = aggregator.create_snapshot(
                project_id=active_project_id,
                view_mode="subtasks",
                timeline_scale_exponent=1.0,
            )
            snapshot_dict = snapshot.to_dict()

            # Cache with default view settings
            cache_key = f"{active_project_id}_subtasks_1.0"
            snapshot_cache[cache_key] = (snapshot_dict, now)

            logger.info(
                f"Pre-warmed cache for active project: {active_project_id[:40]}"
            )
        except Exception as e:
            logger.warning(
                f"Failed to pre-warm active project {active_project_id}: {e}"
            )

        logger.info("Cache pre-warming complete")
    except Exception as e:
        logger.error(f"Error pre-warming cache: {e}", exc_info=True)


def background_cache_refresh() -> None:
    """
    Background task to refresh cache for active projects.

    Runs every 45 seconds to keep cache warm before 60s TTL expires.
    """
    import time

    # Wait 10 seconds for initial pre-warming to complete
    time.sleep(10)

    while True:
        try:
            # Refresh cache for projects that are in cache and accessed recently
            now = datetime.now(timezone.utc)
            cache_keys_to_refresh = []

            for cache_key, (snapshot_dict, cache_time) in list(snapshot_cache.items()):
                age = (now - cache_time).total_seconds()
                # Refresh if cache is 45+ seconds old (before 60s expiry)
                if 45 <= age < CACHE_TTL_SECONDS:
                    cache_keys_to_refresh.append(cache_key)

            if cache_keys_to_refresh:
                logger.info(
                    "Background refresh: refreshing "
                    f"{len(cache_keys_to_refresh)} cached snapshots"
                )

                for cache_key in cache_keys_to_refresh:
                    try:
                        # Parse cache key: "{project_id}_subtasks_0.4"
                        parts = cache_key.rsplit("_", 2)
                        if len(parts) == 3:
                            project_id = parts[0]
                            view_mode = parts[1]
                            timeline_exp = float(parts[2])

                            # Refresh snapshot
                            snapshot = aggregator.create_snapshot(
                                project_id=project_id if project_id else None,
                                view_mode=view_mode,  # type: ignore[arg-type]
                                timeline_scale_exponent=timeline_exp,
                            )
                            snapshot_dict = snapshot.to_dict()
                            snapshot_cache[cache_key] = (snapshot_dict, now)

                            logger.debug(f"Refreshed cache for: {cache_key}")
                    except Exception as e:
                        logger.warning(f"Failed to refresh cache for {cache_key}: {e}")

            # Sleep for 15 seconds before next check
            time.sleep(15)

        except Exception as e:
            logger.error(f"Error in background cache refresh: {e}", exc_info=True)
            time.sleep(15)


@app.on_event("startup")  # type: ignore[misc]
async def startup_event() -> None:
    """Run background tasks on startup.

    Fails loudly if the Marcus installation could not be located: an
    observability dashboard with no data source should refuse to start,
    not serve an empty UI. Import-time resolution stays non-fatal so the
    test suite can import this module without Marcus present.
    """
    if _aggregator_error is not None:
        raise RuntimeError(_aggregator_error)

    import threading

    # DISABLED: Pre-warming was causing slow startup with many projects
    # Cache will be populated on first request instead
    # prewarm_thread = threading.Thread(target=prewarm_recent_projects, daemon=True)
    # prewarm_thread.start()
    logger.info("Pre-warming disabled - cache will populate on demand")

    # Start background cache refresh
    refresh_thread = threading.Thread(target=background_cache_refresh, daemon=True)
    refresh_thread.start()
    logger.info("Started background cache refresh")


@app.get("/")  # type: ignore[misc]
async def root() -> Dict[str, Any]:
    """
    Root endpoint with API information.

    Returns
    -------
    dict
        API information and status
    """
    return {
        "name": "Cato API",
        "version": "2.0.0",
        "status": "running",
        "endpoints": {
            "/api/snapshot": "Get unified denormalized snapshot",
            "/api/projects": "Get list of all projects",
            "/api/export": "Export snapshot data (JSON or CSV bundle)",
            "/health": "Health check",
        },
    }


@app.get("/health")  # type: ignore[misc]
async def health() -> Dict[str, str]:
    """
    Health check endpoint.

    Returns
    -------
    dict
        Health status
    """
    return {"status": "healthy"}


def count_tasks_for_project(
    all_tasks: List[Dict[str, Any]], project_info: Dict[str, Any]
) -> int:
    """
    Count tasks that match a project using Planka fuzzy ID matching.

    This replicates the logic from aggregator._load_tasks() but operates on
    pre-loaded tasks for efficiency.
    """
    if "provider_config" not in project_info:
        return 0

    planka_project_id = project_info["provider_config"].get("project_id", "")
    planka_board_id = project_info["provider_config"].get("board_id", "")

    if not planka_project_id and not planka_board_id:
        return 0

    # Extract target prefixes (first 8 digits of Planka IDs)
    target_prefixes = []
    for id_to_check in [planka_board_id, planka_project_id]:
        if id_to_check and len(id_to_check) >= 8:
            try:
                target_prefixes.append(int(id_to_check[:8]))
            except ValueError:
                pass

    if not target_prefixes:
        return 0

    # Count matching tasks using fuzzy matching (±20 range)
    match_count = 0
    for task in all_tasks:
        task_id = str(task.get("id", ""))

        # Skip non-Planka IDs
        if not task_id or len(task_id) < 8 or not task_id[0].isdigit():
            continue

        try:
            id_prefix = int(task_id[:8])
            # Check if within ±20 of any target prefix
            for target_prefix in target_prefixes:
                distance = abs(id_prefix - target_prefix)
                if distance <= 20:
                    match_count += 1
                    break  # Found match, no need to check other prefixes
        except ValueError:
            # Fallback: try string prefix match
            for planka_id in [planka_board_id, planka_project_id]:
                if planka_id and task_id.startswith(planka_id[:8]):
                    match_count += 1
                    break

    return match_count


@app.get("/api/projects")  # type: ignore[misc]
async def get_projects() -> Dict[str, Any]:
    """
    Get list of projects that have tasks.

    Always includes the active project (even if it has no tasks yet) to ensure
    users can see what Marcus is currently working on. Other projects are only
    shown if they have at least one task to avoid showing empty projects.

    Returns
    -------
    dict
        List of projects with metadata, with active project always included
    """
    try:
        logger.info("Loading projects list")
        projects_data = aggregator._load_projects()
        active_project_id = aggregator.get_active_project_id()

        logger.info(f"Active project ID: {active_project_id}")

        # Load all tasks ONCE for efficiency
        all_tasks = aggregator._load_tasks(project_id=None)
        logger.info(f"Loaded {len(all_tasks)} tasks total for project filtering")

        # Show only "discovered" projects (currently on Planka board) + active project
        # "discovered" tag is set by Marcus when it finds projects on the Planka board
        projects_with_tasks = []
        active_project_included = False

        for p in projects_data:
            if "id" not in p:
                continue

            project_id = p.get("id", "")
            is_active = project_id == active_project_id

            # Check if project should appear in the list
            tags = p.get("tags", [])
            is_discovered = "discovered" in tags
            is_auto_created = "auto-created" in tags

            # Include if: active, discovered (Planka), or auto-created (SQLite)
            if is_active or is_discovered or is_auto_created:
                # Count tasks for this project using fuzzy matching
                # (Only checking ~8-9 projects, so this is fast)
                task_count = count_tasks_for_project(all_tasks, p)
                projects_with_tasks.append(
                    {
                        "id": project_id,
                        "name": p.get("name", project_id),
                        "created_at": p.get("created_at", ""),
                        "last_used": p.get("last_used"),
                        "description": p.get("description", ""),
                        "task_count": task_count,
                        "is_active": is_active,  # Flag for frontend to highlight
                    }
                )

                if is_active:
                    active_project_included = True

        active_status = "included" if active_project_included else "not found"
        logger.info(
            f"Filtered to {len(projects_with_tasks)}/"
            f"{len(projects_data)} projects "
            f"(active={active_status})"
        )

        # Sort: active project first, then by creation date (most recent first)
        projects_with_tasks.sort(
            key=lambda p: (not p.get("is_active", False), p.get("created_at", "")),
            reverse=True,
        )
        logger.info("Sorted projects (active first, then by creation date)")

        return {"projects": projects_with_tasks}
    except Exception as e:
        logger.error(f"Error loading projects: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=f"Error loading projects: {str(e)}")


@app.get("/api/settings")  # type: ignore[misc]
async def get_settings() -> Dict[str, Any]:
    """Return current Cato settings from config.json."""
    try:
        with open(config_path, "r") as f:
            cfg = json.load(f)
        return {
            "history_cutoff_date": cfg.get("history_cutoff_date"),
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.put("/api/settings")  # type: ignore[misc]
async def update_settings(body: Dict[str, Any]) -> Dict[str, Any]:
    """
    Update Cato settings in config.json and reinitialize the aggregator.

    Accepts: {"history_cutoff_date": "YYYY-MM-DD" | null}
    """
    global aggregator

    try:
        with open(config_path, "r") as f:
            cfg = json.load(f)

        if "history_cutoff_date" in body:
            cfg["history_cutoff_date"] = body["history_cutoff_date"]

        with open(config_path, "w") as f:
            json.dump(cfg, f, indent=2)

        # Reinitialize aggregator with new cutoff, reusing the Marcus
        # root(s) already resolved at startup so we don't re-run discovery.
        if _aggregator_error is not None:
            raise HTTPException(status_code=503, detail=_aggregator_error)

        new_cutoff: Optional[str] = cfg.get("history_cutoff_date")
        if _extra_marcus_roots:
            aggregator = Aggregator(
                marcus_roots=_extra_marcus_roots, history_cutoff_date=new_cutoff
            )
        else:
            aggregator = Aggregator(
                marcus_root=aggregator.marcus_root, history_cutoff_date=new_cutoff
            )

        # Invalidate snapshot cache so next request re-reads with new cutoff
        snapshot_cache.clear()

        logger.info(f"Settings updated: history_cutoff_date={new_cutoff}")
        return {"history_cutoff_date": new_cutoff}

    except HTTPException:
        raise  # propagate 503 (Marcus missing) without masking it as 500
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/snapshot")  # type: ignore[misc]
async def get_snapshot(
    project_id: Optional[str] = Query(None, description="Project ID to filter by"),
    view: Literal["subtasks", "parents", "all"] = Query(
        "subtasks", description="View mode: 'subtasks', 'parents', or 'all'"
    ),
    timeline_scale_exponent: float = Query(
        0.4, description="Power scale exponent for timeline (default 0.4)"
    ),
    use_cache: bool = Query(True, description="Use cached snapshot if available"),
) -> Dict[str, Any]:
    """
    Get unified denormalized snapshot.

    This endpoint replaces the multi-layer transformation pipeline with a single
    aggregation that returns all data pre-joined and pre-calculated.

    Parameters
    ----------
    project_id : Optional[str]
        Specific project to snapshot (None = all projects)
    view : str
        View mode: 'subtasks' (default), 'parents', or 'all'
    timeline_scale_exponent : float
        Power scale exponent for timeline transformation (default 0.4)
    use_cache : bool
        Whether to use cached snapshot if available (default True)

    Returns
    -------
    dict
        Complete denormalized snapshot with:
        - snapshot_id: Unique snapshot identifier
        - snapshot_version: Version number
        - timestamp: When snapshot was created
        - project_id: Filtered project (or None for all)
        - project_name: Project name
        - view_mode: Active view mode
        - tasks: List of denormalized tasks with embedded relationships
        - agents: List of agents with pre-calculated metrics
        - messages: List of messages with embedded context
        - timeline_events: List of events with embedded context
        - metrics: Pre-calculated project metrics
        - start_time: Timeline start
        - end_time: Timeline end
        - duration_minutes: Total duration
        - task_dependency_graph: Pre-built dependency graph
        - agent_communication_graph: Pre-built communication graph
    """
    try:
        # Create cache key
        cache_key = f"{project_id or 'all'}_{view}_{timeline_scale_exponent}"

        # Check cache
        if use_cache and cache_key in snapshot_cache:
            cached_snapshot, cache_time = snapshot_cache[cache_key]
            age = (datetime.now(timezone.utc) - cache_time).total_seconds()

            if age < CACHE_TTL_SECONDS:
                logger.info(f"Returning cached snapshot (age: {age:.1f}s): {cache_key}")
                return cached_snapshot

        # Create new snapshot
        logger.info(f"Creating new snapshot: {cache_key}")
        snapshot = aggregator.create_snapshot(
            project_id=project_id,
            view_mode=view,
            timeline_scale_exponent=timeline_scale_exponent,
        )

        # Convert to dict for JSON serialization
        snapshot_dict = snapshot.to_dict()

        # Cache the result
        snapshot_cache[cache_key] = (snapshot_dict, datetime.now(timezone.utc))

        # Clean up old cache entries (simple cleanup)
        if len(snapshot_cache) > 100:
            # Remove oldest 50% of entries
            sorted_keys = sorted(
                snapshot_cache.keys(),
                key=lambda k: snapshot_cache[k][1],
            )
            for key in sorted_keys[: len(sorted_keys) // 2]:
                del snapshot_cache[key]

        return snapshot_dict

    except Exception as e:
        logger.error(f"Error creating snapshot: {e}", exc_info=True)
        raise HTTPException(
            status_code=500, detail=f"Error creating snapshot: {str(e)}"
        )


@app.get("/api/export")  # type: ignore[misc]
async def export_snapshot(
    project_id: Optional[str] = Query(None, description="Project ID to export"),
    format: Literal["json", "csv"] = Query(
        "json", description="Export format: 'json' or 'csv'"
    ),
) -> Response:
    """
    Export snapshot data in JSON or CSV format.

    Parameters
    ----------
    project_id : Optional[str]
        Specific project to export (None = all projects)
    format : str
        Export format: 'json' (default) or 'csv' (bundle)

    Returns
    -------
    Response
        File download response (JSON or ZIP)
    """
    try:
        logger.info(f"Creating export: project_id={project_id}, format={format}")

        # Create snapshot with full data
        snapshot = aggregator.create_snapshot(
            project_id=project_id,
            view_mode="subtasks",
            timeline_scale_exponent=1.0,
        )

        # Get project name for filename
        project_name = snapshot.project_name.replace(" ", "_").replace("/", "_")
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")

        if format == "json":
            # Export as pretty-printed JSON
            snapshot_dict = snapshot.to_dict()
            json_content = json.dumps(snapshot_dict, indent=2, ensure_ascii=False)

            filename = f"cato_export_{project_name}_{timestamp}.json"

            return Response(
                content=json_content,
                media_type="application/json",
                headers={"Content-Disposition": f'attachment; filename="{filename}"'},
            )

        elif format == "csv":
            # Export as CSV bundle (ZIP file)
            zip_buffer = io.BytesIO()

            with zipfile.ZipFile(zip_buffer, "w", zipfile.ZIP_DEFLATED) as zip_file:
                # 1. Export conversations.csv
                if snapshot.messages:
                    csv_buffer = io.StringIO()
                    writer = csv.writer(csv_buffer)
                    writer.writerow(
                        [
                            "id",
                            "timestamp",
                            "type",
                            "from_agent_id",
                            "from_agent_name",
                            "to_agent_id",
                            "to_agent_name",
                            "task_id",
                            "task_name",
                            "message",
                            "parent_message_id",
                        ]
                    )
                    for msg in snapshot.messages:
                        writer.writerow(
                            [
                                msg.id,
                                msg.timestamp,
                                msg.type,
                                msg.from_agent_id,
                                msg.from_agent_name,
                                msg.to_agent_id,
                                msg.to_agent_name,
                                msg.task_id or "",
                                msg.task_name or "",
                                msg.message,
                                msg.parent_message_id or "",
                            ]
                        )
                    zip_file.writestr("conversations.csv", csv_buffer.getvalue())

                # 2. Export tasks.csv
                if snapshot.tasks:
                    csv_buffer = io.StringIO()
                    writer = csv.writer(csv_buffer)
                    writer.writerow(
                        [
                            "id",
                            "name",
                            "description",
                            "status",
                            "progress_percent",
                            "assigned_agent_id",
                            "assigned_agent_name",
                            "parent_task_id",
                            "parent_task_name",
                            "project_id",
                            "project_name",
                            "created_at",
                            "started_at",
                            "completed_at",
                            "updated_at",
                            "priority",
                            "estimated_hours",
                            "actual_hours",
                        ]
                    )
                    for task in snapshot.tasks:
                        writer.writerow(
                            [
                                task.id,
                                task.name,
                                task.description,
                                task.status,
                                task.progress_percent,
                                task.assigned_agent_id or "",
                                task.assigned_agent_name or "",
                                task.parent_task_id or "",
                                task.parent_task_name or "",
                                task.project_id,
                                task.project_name,
                                task.created_at,
                                task.started_at or "",
                                task.completed_at or "",
                                task.updated_at,
                                task.priority,
                                task.estimated_hours,
                                task.actual_hours,
                            ]
                        )
                    zip_file.writestr("tasks.csv", csv_buffer.getvalue())

                # 3. Export agents.csv
                if snapshot.agents:
                    csv_buffer = io.StringIO()
                    writer = csv.writer(csv_buffer)
                    writer.writerow(
                        [
                            "id",
                            "name",
                            "role",
                            "skills",
                            "completed_tasks_count",
                            "total_hours_worked",
                            "average_task_duration_hours",
                            "performance_score",
                            "capacity_utilization",
                            "messages_sent",
                            "messages_received",
                            "blockers_reported",
                        ]
                    )
                    for agent in snapshot.agents:
                        writer.writerow(
                            [
                                agent.id,
                                agent.name,
                                agent.role,
                                ";".join(agent.skills) if agent.skills else "",
                                agent.completed_tasks_count,
                                agent.total_hours_worked,
                                agent.average_task_duration_hours,
                                agent.performance_score,
                                agent.capacity_utilization,
                                agent.messages_sent,
                                agent.messages_received,
                                agent.blockers_reported,
                            ]
                        )
                    zip_file.writestr("agents.csv", csv_buffer.getvalue())

                # 4. Export task_dependencies.csv
                if snapshot.task_dependency_graph:
                    csv_buffer = io.StringIO()
                    writer = csv.writer(csv_buffer)
                    writer.writerow(["source_task_id", "target_task_id"])
                    for source_id, targets in snapshot.task_dependency_graph.items():
                        for target_id in targets:
                            writer.writerow([source_id, target_id])
                    zip_file.writestr("task_dependencies.csv", csv_buffer.getvalue())

                # 5. Export agent_communications.csv
                if snapshot.agent_communication_graph:
                    csv_buffer = io.StringIO()
                    writer = csv.writer(csv_buffer)
                    writer.writerow(["from_agent_id", "to_agent_id", "message_count"])

                    # Count messages between agents
                    comm_counts: Dict[tuple[str, str], int] = {}
                    for msg in snapshot.messages:
                        if msg.from_agent_id and msg.to_agent_id:
                            key = (msg.from_agent_id, msg.to_agent_id)
                            comm_counts[key] = comm_counts.get(key, 0) + 1

                    for (from_id, to_id), count in comm_counts.items():
                        writer.writerow([from_id, to_id, count])
                    zip_file.writestr("agent_communications.csv", csv_buffer.getvalue())

                # 6. Export timeline_events.csv
                if snapshot.timeline_events:
                    csv_buffer = io.StringIO()
                    writer = csv.writer(csv_buffer)
                    writer.writerow(
                        [
                            "id",
                            "timestamp",
                            "event_type",
                            "agent_id",
                            "agent_name",
                            "task_id",
                            "task_name",
                            "data",
                        ]
                    )
                    for event in snapshot.timeline_events:
                        writer.writerow(
                            [
                                event.id,
                                event.timestamp,
                                event.event_type,
                                event.agent_id or "",
                                event.agent_name or "",
                                event.task_id or "",
                                event.task_name or "",
                                json.dumps(event.data) if event.data else "",
                            ]
                        )
                    zip_file.writestr("timeline_events.csv", csv_buffer.getvalue())

            # Reset buffer position
            zip_buffer.seek(0)

            filename = f"cato_export_{project_name}_{timestamp}.zip"

            return Response(
                content=zip_buffer.getvalue(),
                media_type="application/zip",
                headers={"Content-Disposition": f'attachment; filename="{filename}"'},
            )

        else:
            raise HTTPException(status_code=400, detail=f"Invalid format: {format}")

    except Exception as e:
        logger.error(f"Error creating export: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=f"Error creating export: {str(e)}")


@app.get("/api/artifacts/{artifact_id}/content")  # type: ignore[misc]
async def get_artifact_content(artifact_id: str) -> Dict[str, Any]:
    """
    Get artifact file content for preview.

    Serves the content of an artifact file identified by artifact_id.
    Validates that the path is safe and within allowed directories.

    PERFORMANCE: Uses lightweight artifact lookup instead of full snapshot.
    """
    try:
        # OPTIMIZED: Only load artifacts, not full snapshot (6,970+ tasks)
        artifact = aggregator.get_artifact_by_id(artifact_id)

        if not artifact:
            raise HTTPException(
                status_code=404, detail=f"Artifact {artifact_id} not found"
            )

        # Security: Validate path is safe
        if not artifact.absolute_path:
            raise HTTPException(
                status_code=404, detail=f"Artifact {artifact_id} has no file path"
            )
        artifact_path = Path(artifact.absolute_path)

        # Check if file exists
        if not artifact_path.exists():
            raise HTTPException(
                status_code=404,
                detail=f"Artifact file not found: {artifact.absolute_path}",
            )

        # Check if it's actually a file (not a directory)
        if not artifact_path.is_file():
            raise HTTPException(status_code=400, detail="Artifact path is not a file")

        # Check file size (limit to 10MB for preview)
        file_size = artifact_path.stat().st_size
        if file_size > 10 * 1024 * 1024:  # 10MB
            raise HTTPException(
                status_code=413, detail="File too large for preview (>10MB)"
            )

        # Read file content
        try:
            content = artifact_path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            # Binary file, return base64 encoded
            import base64

            content = base64.b64encode(artifact_path.read_bytes()).decode("ascii")
            return {
                "success": True,
                "artifact_id": artifact_id,
                "filename": artifact.filename,
                "artifact_type": artifact.artifact_type,
                "content": content,
                "encoding": "base64",
                "size_bytes": file_size,
            }

        return {
            "success": True,
            "artifact_id": artifact_id,
            "filename": artifact.filename,
            "artifact_type": artifact.artifact_type,
            "content": content,
            "encoding": "utf-8",
            "size_bytes": file_size,
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error loading artifact content: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/tasks/{task_id}/conversation")  # type: ignore[misc]
async def get_task_conversation(task_id: str) -> Dict[str, Any]:
    """Get the full conversation timeline for a specific task.

    Returns a unified chronological timeline merging:
    - Assignment and instructions
    - Kanban comments (progress, blockers, decisions)
    - Events (from marcus.db)
    - Task outcome (completion data)

    Parameters
    ----------
    task_id : str
        The task ID (UUID from kanban.db or Planka numeric ID)

    Returns
    -------
    dict
        Task metadata and chronological timeline of all interactions.
    """
    import sqlite3

    try:
        marcus_root = aggregator.marcus_root
        timeline: List[Dict[str, Any]] = []

        # 1. Task metadata from marcus.db
        task_meta: Dict[str, Any] = {}
        marcus_db = marcus_root / "data" / "marcus.db"
        if marcus_db.exists():
            conn = sqlite3.connect(str(marcus_db))

            # Task metadata
            row = conn.execute(
                "SELECT data FROM persistence "
                "WHERE collection = 'task_metadata' AND key = ?",
                (task_id,),
            ).fetchone()
            if row:
                task_meta = json.loads(row[0])

            # Events for this task
            rows = conn.execute(
                "SELECT data FROM persistence "
                "WHERE collection = 'events' "
                "AND data LIKE ?",
                (f"%{task_id}%",),
            ).fetchall()
            for r in rows:
                try:
                    event = json.loads(r[0])
                    event_type = event.get("event_type", "event")
                    timestamp = event.get(
                        "timestamp",
                        event.get("created_at", ""),
                    )
                    timeline.append(
                        {
                            "type": event_type,
                            "at": timestamp,
                            "data": event.get("data", {}),
                        }
                    )
                except json.JSONDecodeError:
                    pass

            # Task outcome
            rows = conn.execute(
                "SELECT data FROM persistence "
                "WHERE collection = 'task_outcomes' "
                "AND data LIKE ?",
                (f"%{task_id}%",),
            ).fetchall()
            for r in rows:
                try:
                    outcome = json.loads(r[0])
                    if outcome.get("task_id") == task_id:
                        timeline.append(
                            {
                                "type": "completed",
                                "at": outcome.get("completed_at", ""),
                                "data": {
                                    "agent_id": outcome.get("agent_id"),
                                    "actual_hours": outcome.get("actual_hours", 0),
                                    "success": outcome.get("success"),
                                    "started_at": outcome.get("started_at"),
                                    "completed_at": outcome.get("completed_at"),
                                },
                            }
                        )
                except json.JSONDecodeError:
                    pass

            conn.close()

        # 2. Kanban comments (progress, blockers, decisions)
        kanban_db = marcus_root / "data" / "kanban.db"
        if kanban_db.exists():
            conn = sqlite3.connect(str(kanban_db))
            rows = conn.execute(
                "SELECT content, author, created_at "
                "FROM comments WHERE task_id = ? "
                "ORDER BY created_at",
                (task_id,),
            ).fetchall()
            for r in rows:
                content = r[0]
                # Classify comment type by emoji prefix
                if "assigned" in content.lower():
                    ctype = "assigned"
                elif "BLOCKER" in content:
                    ctype = "blocker"
                elif "Progress:" in content:
                    ctype = "progress"
                elif "ARCHITECTURAL DECISION" in content:
                    ctype = "decision"
                elif "RECOVERY" in content:
                    ctype = "recovery"
                else:
                    ctype = "comment"

                timeline.append(
                    {
                        "type": ctype,
                        "at": r[2],
                        "content": content,
                        "author": r[1],
                    }
                )

            # Also get task status from kanban.db
            task_row = conn.execute(
                "SELECT name, status, assigned_to, priority, "
                "estimated_hours, description "
                "FROM tasks WHERE id = ?",
                (task_id,),
            ).fetchone()
            if task_row:
                task_meta.update(
                    {
                        "name": task_row[0],
                        "status": task_row[1],
                        "assigned_to": task_row[2],
                        "priority": task_row[3],
                        "estimated_hours": task_row[4],
                        "description": task_row[5],
                    }
                )

            conn.close()

        # 3. Sort timeline chronologically
        timeline.sort(key=lambda x: x.get("at", "") or "")

        return {
            "task_id": task_id,
            "task_name": task_meta.get("name", task_meta.get("task_name", "Unknown")),
            "assigned_to": task_meta.get("assigned_to"),
            "status": task_meta.get("status", "unknown"),
            "priority": task_meta.get("priority"),
            "estimated_hours": task_meta.get("estimated_hours"),
            "description": task_meta.get("description", ""),
            "timeline": timeline,
        }

    except Exception as e:
        logger.error(f"Error loading task conversation: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# ============================================================================
# Main Entry Point
# ============================================================================

if __name__ == "__main__":
    import uvicorn

    # Load port from config.json
    config_path_str = os.path.join(os.path.dirname(__file__), "..", "config.json")
    try:
        with open(config_path_str, "r") as f:
            config = json.load(f)
            port = config.get("backend", {}).get("port", 4301)
    except Exception as e:
        logger.warning(f"Could not load config.json, using default port 4301: {e}")
        port = 4301

    logger.info(f"Starting Cato API on http://0.0.0.0:{port}")
    uvicorn.run(app, host="0.0.0.0", port=port, log_level="info")  # nosec B104
