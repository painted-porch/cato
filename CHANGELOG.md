# Changelog

All notable changes to Cato will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

**Compatibility:** Cato versions independently from Marcus. See README for
minimum compatible Marcus version.

## [Unreleased]

### Changed
- **Cato reads a Marcus run only through the kernel's door** (Marcus issue
  #1024, kernel contract 2.1.0). From that version Marcus writes its
  conversation logs and agent-event log under its data directory, so Cato
  reads `data/logs/conversations/` and `data/logs/agent_events/` in each
  configured root, and still reads `logs/` for runs made by an older Marcus.
  Decisions and artifacts are read from
  `data/project_history/<project_id>/decisions.json` and `artifacts.json`,
  which the contract names; Cato no longer imports Marcus's
  `ProjectHistoryPersistence` or replaces one of its methods at run time, and
  `tests/test_marcus_door.py` fails if any Marcus module is imported again.
- **The Marcus install path is now configurable per machine.** Cato previously
  hardcoded `/Users/lwgray/dev/marcus` in several places, making it unusable by
  anyone else. The Marcus location is now resolved dynamically: the `MARCUS_ROOT`
  environment variable, then `config.local.json` / `config.json`, then
  auto-detection (Marcus as a sibling of Cato, or `~/dev/marcus`). On first
  `./cato start`, the CLI prompts for the Marcus root, validates that it
  contains both `data/` and `src/`, and saves it to `config.local.json`
  (gitignored); subsequent starts reuse it silently.
- **`Aggregator` auto-detection now uses the shared resolver.** Its previous
  fallback assumed Cato was a subdirectory of Marcus (a leftover from when
  Cato lived in the Marcus repo) and silently pointed at the Cato root.
- **The dashboard's own tests now run in CI.**
  The `Test Suite` workflow has a `Dashboard tests` job that installs the frontend, type-checks it and runs its Vitest suite; until now those tests ran only on a developer's machine.

### Fixed
- **Cato now fails loudly when Marcus cannot be located** instead of serving
  an empty dashboard. A no-arg `Aggregator()` and backend startup raise a
  clear error directing the user to set `MARCUS_ROOT` or run `./cato`.
- **A project's task graph no longer changes each time it is drawn.**
  Cato keeps the parsed `subtasks.json` in memory between snapshots, and the snapshot pipeline edited those cached task records in place.
  One step hands a parent's dependencies to its first subtask, the one with no dependencies; after it had run once that subtask had dependencies, so the next snapshot picked another subtask and added the edges again.
  On a real 56-task project the graph had 95 dependency edges on the first snapshot, 107 on the second and 117 from the third on, so a dashboard that had been open for a while drew arrows, bottleneck rings and redundant-dependency marks that a freshly started one did not.
  The pipeline now works on copies of the project's subtasks (`cato_src/core/aggregator.py`), and `tests/test_snapshot_repeatable.py` holds it to one rule: the answer does not depend on what was asked before.
- **`./cato start` and `./cato status` now report the dashboard's real address.**
  The dev server was moved to port 5847 with "take the next free port if busy" in #43, but `config.json`, the launcher and the docs still said 5173.
  `./cato start` printed an address nothing listened on, and `./cato status` said the frontend was stopped while it was running.
  The launcher also asked "is anything listening on the configured port?" to decide whether its frontend was up, so another program on that port counted as Cato's dashboard.
  The port is now written once, in `config.json` (`frontend.port`, 5847), and `dashboard/vite.config.ts` reads it from there.
  The launcher finds this checkout's own dev server by its path, asks the operating system which port it listens on, and prints that.
- **Task labels in the network graph no longer run into each other, and the legend no longer covers the graph.**
  Nodes were placed by dividing the canvas evenly, with no regard for how wide a label is, so two nodes 40 pixels apart sat under labels 135 pixels wide; in a dense view the text was an unreadable smear.
  The legend was drawn on top of the canvas and hid whatever was laid out beneath it.
  Measured on a real 56-task project across nine window-and-view combinations: 372 overlapping label pairs, 250 labels drawn over another node and 86 nodes under the legend before; 0, 0 and 0 after.
  Labels now wrap onto two lines, nodes in a layer are pushed apart until each has the room its own label needs, and a graph too large for the canvas is scaled to fit (`dashboard/src/components/networkGraph.layout.ts`).
  The legend is a side panel that can be closed, and the toolbar has zoom out, zoom in and Fit buttons.
  A node's full name is its tooltip.
- **The network graph is no longer rebuilt on every render.**
  It was torn down and redrawn each time the component rendered, for example when the pointer moved over a design-origin pill, which also threw away the user's zoom and pan.
  It is now rebuilt when the tasks or the canvas size change.
- **A snapshot's timeline events are the events about its own tasks.**
  Marcus writes each agent event with the task and the agent inside the line's `data`; Cato looked for them at the top of the line, where they never are.
  So no event was ever tied to a task or an agent, none was ever left out, and every project's snapshot carried every event on disk.
  On real data a 56-task project's snapshot held 82,601 events and weighed 26.3 MB; it now holds the 38 that are about its tasks and weighs 0.25 MB.
  The task panel, which lists the events of the task you click, was always empty; for a five-task project it now lists 13 events across three tasks.
  An event that names no task is no longer shown, because nothing in it says which project it belongs to.
- **The "Cost by agent" chart no longer shows the same agent twice under one name.**
  The cost summary has one entry per agent and role, so an agent that worked tasks and also had Marcus make model calls on its behalf has two.
  The chart drew both under the agent's name alone and gave both the same React key, so the name appeared twice with only the bar colour to tell the rows apart, and React logged a duplicate-key warning on every render.
  Such an agent's rows now read `agent_1 · worker` and `agent_1 · planner`, every row has its own key and a tooltip with its cost and event count, and the label column widens to fit the longest label.
  On a real three-agent project the chart had 3 repeated names and logged 9 warnings in 12 seconds; it now has none of either.

### Removed
- **The six `/api/historical/*` endpoints and the Marcus code they imported.**
  They served a post-project analysis built on Marcus's `src/analysis/post_project_analyzer.py`, which left Marcus on 2025-12-14.
  Since then the import failed at every start, the backend logged an error with a traceback, every one of the six endpoints answered 503, and the dashboard never called them.
  `backend/api.py` now imports no Marcus module at all; it had imported `src.analysis.aggregator`, `src.analysis.post_project_analyzer`, `src.analysis.query_api` and `src.core.project_registry`.
  `tests/test_backend_api_door.py` fails if one is imported again or a historical route comes back.
  The cost routes in `backend/cost_routes.py` still import Marcus's cost modules; that is a separate change.
- **The transcript sweep: Cato no longer reads Claude Code transcripts or adds cost rows to Marcus's ledger.**
  While the Cost tab was open, every 30 seconds, Cato read every transcript under `~/.claude/projects/` and wrote a cost row for each model call it could tie to a Marcus project.
  It did that with Marcus's own `WorkerJSONLIngester`, imported from the Marcus checkout, so a cost number depended on whether a dashboard happened to be open, and on a log format Claude Code says can change in any release.
  Cost now reaches the ledger through Marcus's own tools: the software launcher reports each Claude Code session's totals with `report_cost` (Marcus #1116 and #1120, kernel contract 2.5.0), and a reader such as Cato opens the ledger read-only (contract section 8).
  A real run on 2026-12-19 (three workers, six sessions) showed every session's totals arriving that way.
  Against this sweep, run on a copy of that run's ledger, the main model's token totals were identical for all three workers, and the launcher had also recorded the small background calls the transcripts leave out.
  Removed: `POST /api/cost/ingest`, `backend/cost_ingest.py`, and the dashboard's call to it.
  The Cost tab shows the same numbers as before for every row already in a ledger.
  **What changes for a reader of the Cost tab.** A run reported by the launcher has one row per model per session, not one row per model call, so its session and turn counts read 0 and there is no per-turn view of a session; and a card's tokens are those of the whole session that worked it.
  **Upgrade note.** Worker cost appears only for runs started with a Marcus launcher that has Marcus #1121, on a server with kernel contract 2.5.0 or later. With an older launcher or server the Cost tab shows Marcus's own cost only, so update Marcus before, or together with, this version of Cato.
  `tests/test_cost_no_transcript_sweep.py` fails if the route or the import comes back, and names the two ledger writes Cato can still make (a budget cap and a model price) and the three Marcus modules it still imports.

## [0.3.4] - 2026-05-17

Bugfix release.

### Fixed
- **Hex project IDs with all-digit prefixes loaded only a few tasks.** Marcus
  projects use 32-character hexadecimal IDs. The fast task-loading path checked
  whether a project was a numeric Planka project by inspecting only the first
  8 characters of its ID. A hex ID whose first 8 characters were coincidentally
  all decimal digits (e.g. `10519982...`) was misclassified as a Planka
  project, routing it down a prefix-matching path that silently dropped every
  hex task ID. Affected projects showed only the 2-4 tasks recovered from
  conversation logs in the DAG, Swim Lane, and Board views instead of the full
  task list. The check now requires the entire ID to be numeric.

## [0.3.3] - 2026-05-17

Adds the cost dashboard — a full per-project / per-task / per-tool view of
Marcus token spend.

### Added
- **Cost dashboard.** New `/api/cost/*` endpoints backed by Marcus, with a
  real-time cost tab and Historical / Budget / Pricing tabs.
- Project-first dashboard layout with project as the primary axis across the
  API and UI; unified project picker; Historical and Pricing surfaced in
  Settings.
- Per-task and per-tool cost audit views; operation-taxonomy drill-down in the
  Real-time tab.
- Subtask timing rolls up onto auto-completed parent tasks.
- Show Subtasks / Parents / All toggle on graph views.
- Persistent project names and global CSS theme tokens.

### Changed
- Aggregator mirrors Marcus's runs/path rename.
- Worker JSONL ingestion wired through; pricing UX cleanup.
- Dashboard dev server moved to port 5847 with auto-bump.

## [0.3.2] - 2026-05-07

Three regressions from the v0.3.1 project-scoped fast path. All showed up as
DAG/Board nodes being absent at project start and only "appearing" once an
agent worked on them.

### Fixed
- **Hex-Planka projects load all parents from creation time.**
  The slow path has two candidate-resolution strategies depending on whether
  the Planka board_id has a numeric 8-char prefix. For numeric prefixes it
  fuzzy-matches task IDs; for non-numeric (hex) prefixes it falls back to
  filtering by ``metadata.project_id`` directly. The fast path only
  implemented the prefix-match branch, so for hex-Planka projects (e.g.
  board_id starts with "05c39bc6") only tasks already mentioned in
  conversation logs surfaced — typically just the design tasks. Other parent
  tasks (Implement X, Compose Y, About:, Marcus Planning:) were absent until
  agents picked them up. Adds the project_id metadata fallback when no
  Planka ID has a numeric prefix.
- **Unstarted parent tasks render at creation time.**
  `_load_parent_tasks_by_ids` only set `task["status"]` when an outcome row
  existed, so tasks created in `marcus.db` but not yet started had no status
  field and were treated as filtered/missing downstream. Restores the prior
  `task.setdefault("status", "todo")` default.
- **Dependency-only parents are pulled into the project's task set.**
  The slow path also collected dependency-implied parents (if matched task B
  depends on parent A, A is included even if A hadn't surfaced via
  conversations or Planka prefix matching). The fast path skipped that walk.
  Adds a bounded BFS (max 8 levels) over `dependencies` after the initial
  parent fetch.

## [0.3.1] - 2026-05-06

**The performance & polish release.** Cuts cold snapshot load from 8s to ~1s on
large Marcus deployments, scopes conversation logs correctly to project, and
cleans up several DAG/Board UI rough edges. No API changes.

### Performance
- Cold snapshot load **8.1s → 1.1s** on real data (~7×, no staleness window).
  - New project-scoped fast path in `_load_tasks` uses SQL `WHERE key IN (...)`
    against `marcus.db` plus mtime-validated `subtasks.json`; only the project's
    ~10 rows are enriched instead of all 11k.
  - `enrich_tasks_with_timing` replaces O(n×m) prefix scan with longest-prefix
    index (also fixes a latent bug where parents matched subtask outcomes).
  - `_load_decisions` / `_load_artifacts` skip Marcus's per-call 50k-file
    conversation re-glob via a scoped contextmanager that supplies pre-computed
    task IDs; `ProjectHistoryPersistence` reused across both calls.
  - Log-file scans pre-filter via year-prefix glob and filename date check
    before `stat()`, avoiding 49k unnecessary syscalls in 50k-file dirs.
  - mtime/size-based caches for parsed messages and events.
- All SQL queries on Marcus's database open with `PRAGMA query_only=1`.
- `[timing]` log lines added around each load phase for ongoing visibility.

### Added
- Multi-path aggregator support for parallel Marcus instances
- Subtask grouping context surfaced across DAG, Swimlane, and Board views
- Header pill strip in DAG view showing all design tasks
- Hover-highlight in DAG and max-3 expand in Board replace cluttered grouping marks
- Ghost-group column breakdown in DAG layout
- History cutoff date setting filters projects and log files
- Parallel kanban enrichment for multi-experiment Marcus setups
- AI blocker suggestions surfaced in Board view
- Project Info / About Tasks pane cleanup
- Opt-in "Reset timeline on tab switch" toggle in header settings (off by default)
- Header timestamp suffix disambiguates duplicate project names

### Fixed
- Board column scroll restored via absolute positioning and fixed flex height chain
- Aggregator normalizes `realtime_*.jsonl` entries for Conversation view
- Conversations now scoped to the active project; "general" group always last
- `UnboundLocalError` on `project_info` in the all-projects code path

### Tooling
- `cato` launcher renames the backend process to `cato-backend` so `pkill`
  targets only this project; frontend kill scoped to the project's path
- `.claude/` added to `.gitignore`

## [0.3.0] - 2026-04-07

**The Quality & Observability release.** Adds Epictetus quality dashboard,
display_role task classification, design phase visibility in Swim Lanes,
and Project Info drawer. Requires Marcus >= 0.3.0 for quality_assessments.

### Added
- **Quality dashboard tab** — visualizes Epictetus code audit reports with sub-tabs: Agents (default, effectiveness bars, root cause attributions), Scores (dimension bars, smoke tests, coordination), Issues (ghost code, cross-agent, findings), Recommendations (instruction quality, project/global scope filtering)
- **Display role system** — three-tier task classification (work/structural/context) computed by the aggregator, controlling which tasks appear in each visualization view
- **Design phase in Swim Lane** — dedicated "Marcus / Planning" lane with dashed ghost-node styling
- **Ghost nodes in DAG** — design/structural tasks rendered as hollow rings with dashed stroke
- **Project Info drawer** — context tasks surfaced in a dedicated drawer
- **QualityAssessment dataclass** and aggregator method to load audit reports from marcus.db

### Changed
- Quality tab hides metrics sidebar and timeline scrubber for full viewport width
- Metrics exclude structural and context tasks from completion counts
- Dependency graph excludes context tasks; structural tasks preserve DAG topology

### Fixed
- `auto_completed` label no longer misclassifies work tasks as context
- Context tasks filtered from agent swim lanes

## [0.2.1] - 2026-03-29
### Added
- Pre-commit hooks: mypy, black, isort, flake8, pydocstyle, bandit, detect-secrets
- GitHub Actions CI/CD workflows: quality checks, test suite, Claude code review, version gate
- Configuration files: `.flake8`, `.coveragerc`, `pytest.ini`, `.secrets.baseline`
- Expanded dev dependencies (pytest-asyncio, pytest-cov, isort, flake8, bandit, httpx)
- Custom pre-commit hooks for naive datetime detection and changelog reminders

### Fixed
- All existing lint, type annotation, and formatting issues across the codebase
- Setuptools flat-layout package discovery error in CI
- Deprecated license format in pyproject.toml
- Historical API integration tests now skip gracefully when Marcus is not installed

## [0.1.1] - 2026-03-09
### Added
- Decisions/artifacts support in aggregator
- Data export functionality for multi-agent analysis
- Project filtering with efficient fuzzy matching
- Background refresh for projects

### Fixed
- JSON fallback and view-mode filtering for decisions/artifacts
- Duplicate client-side project filtering
- Network view filtering by selected project
- Progress tracking and analysis caching issues
- Power scale exponent set to 1.0 for linear timeline consistency

### Changed
- Removed historical analysis UI, keeping only live mode
- Removed mock mode, switched to live-only data
- Optimized /api/projects to load tasks once instead of per-project

## [0.1.0] - 2026-03-01
### Added
- Initial release of Cato visualization dashboard
- Network graph for task dependency visualization
- Agent swim lanes timeline view
- Conversation view for agent message flow
- Real-time metrics panel
- Timeline playback functionality
- Project filtering
- Auto-refresh with configurable intervals
- FastAPI backend serving Marcus data
- React + TypeScript frontend
- Zustand state management
- Docker integration with Marcus

[Unreleased]: https://github.com/lwgray/cato/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/lwgray/cato/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/lwgray/cato/compare/v0.1.1...v0.2.1
[0.1.1]: https://github.com/lwgray/cato/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/lwgray/cato/releases/tag/v0.1.0
