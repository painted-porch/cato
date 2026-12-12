"""
Integration tests: the ``cato`` launcher reports the dashboard's real address.

The dashboard's dev server (Vite) was moved to port 5847 with "take the next
free port if that one is busy" (Cato #43), but the launcher kept reading port
5173 from ``config.json``. ``./cato start`` printed an address nothing
listened on, and ``./cato status`` said the frontend was stopped while it was
running. Worse, the launcher decided "is my frontend running?" by asking
whether *anything* listened on the configured port, so another program on that
port counted as Cato's dashboard.

These tests run the real launcher script in a sandbox. A small stand-in plays
Vite: it has Vite's path, so the launcher finds it the same way, and it
listens on a port the test chooses. Nothing here needs Node or a network.
"""

import json
import os
import re
import shutil
import signal
import socket
import subprocess  # nosec B404 - tests run the repo's own launcher script
import sys
import time
from pathlib import Path
from typing import Iterator, List

import pytest

pytestmark = pytest.mark.integration

REPO_ROOT = Path(__file__).resolve().parents[1]
ANSI = re.compile(r"\x1b\[[0-9;]*m")

FAKE_VITE = """\
import http.server, os, socketserver
socketserver.TCPServer.allow_reuse_address = True
port = int(os.environ["FAKE_VITE_PORT"])
with socketserver.TCPServer(("127.0.0.1", port), http.server.BaseHTTPRequestHandler) as s:
    s.serve_forever()
"""


def _free_port() -> int:
    """Return a TCP port nothing is listening on right now."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _pids_listening_on(port: int) -> List[int]:
    """Return the PIDs listening on a local TCP port."""
    found = subprocess.run(  # nosec B603 B607 - fixed arguments
        ["lsof", "-nP", "-t", f"-iTCP:{port}", "-sTCP:LISTEN"],
        capture_output=True,
        text=True,
    )
    return [int(pid) for pid in found.stdout.split()]


def _wait_until_listening(port: int, seconds: float = 10.0) -> None:
    """Block until something listens on the port, or fail the test."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if _pids_listening_on(port):
            return
        time.sleep(0.05)
    pytest.fail(f"nothing listened on port {port} within {seconds} seconds")


@pytest.fixture
def sandbox(tmp_path: Path) -> Path:
    """Build a copy of the launcher with a stand-in Vite beside it.

    The sandbox holds the real ``cato`` script, the ``cato_src`` package it
    imports, a ``config.json`` whose ports nothing uses, and
    ``dashboard/node_modules/.bin/vite``, which is the stand-in.
    """
    root = tmp_path / "cato_root"
    bin_dir = root / "dashboard" / "node_modules" / ".bin"
    bin_dir.mkdir(parents=True)
    (root / "cato").write_bytes((REPO_ROOT / "cato").read_bytes())
    (root / "cato").chmod(0o755)
    shutil.copytree(
        REPO_ROOT / "cato_src",
        root / "cato_src",
        ignore=shutil.ignore_patterns("__pycache__"),
    )
    (bin_dir / "vite").write_text(FAKE_VITE)
    (root / "config.json").write_text(
        json.dumps(
            {
                "backend": {"host": "localhost", "port": _free_port()},
                "frontend": {"port": _free_port()},
            }
        )
    )
    return root


@pytest.fixture
def configured_port(sandbox: Path) -> int:
    """Return the frontend port written in the sandbox's ``config.json``."""
    return int(json.loads((sandbox / "config.json").read_text())["frontend"]["port"])


@pytest.fixture
def running_vite(sandbox: Path) -> Iterator[int]:
    """Run the stand-in Vite on a port of its own and yield that port.

    The port differs from the configured one on purpose: that is what
    happens when Vite finds its port busy and takes the next free one.
    """
    port = _free_port()
    process = subprocess.Popen(  # nosec B603 - the stand-in written above
        [sys.executable, str(sandbox / "dashboard" / "node_modules" / ".bin" / "vite")],
        env=dict(os.environ, FAKE_VITE_PORT=str(port)),
    )
    try:
        _wait_until_listening(port)
        yield port
    finally:
        process.kill()
        process.wait(timeout=10)


def _launcher(sandbox: Path, command: str, **env: str) -> str:
    """Run one launcher command in the sandbox and return its plain output.

    Parameters
    ----------
    sandbox : Path
        The sandbox root holding the ``cato`` script.
    command : str
        The launcher command, for example ``"status"``.
    **env : str
        Extra environment variables for the launcher.

    Returns
    -------
    str
        Standard output with colour codes removed.
    """
    result = subprocess.run(  # nosec B603 B607 - the launcher under test
        ["bash", "./cato", command],
        cwd=sandbox,
        env=dict(os.environ, **env),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=60,
    )
    return ANSI.sub("", result.stdout)


def _frontend_lines(output: str) -> str:
    """Return the status lines about the frontend, joined."""
    lines = output.splitlines()
    start = next(i for i, line in enumerate(lines) if line.startswith("Frontend:"))
    return " ".join(line.strip() for line in lines[start : start + 2])


def test_status_names_the_port_the_frontend_listens_on(
    sandbox: Path, running_vite: int
) -> None:
    """``status`` reports the running dev server and the address it serves."""
    status = _frontend_lines(_launcher(sandbox, "status"))

    assert ("Running" in status, f"http://localhost:{running_vite}" in status) == (
        True,
        True,
    )


def test_status_does_not_take_another_program_for_the_frontend(
    sandbox: Path, configured_port: int
) -> None:
    """Something else on the configured port is not Cato's dashboard."""
    with socket.socket() as squatter:
        squatter.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        squatter.bind(("127.0.0.1", configured_port))
        squatter.listen()

        status = _frontend_lines(_launcher(sandbox, "status"))

    assert status.startswith("Frontend: Stopped")


def test_status_says_stopped_when_no_frontend_runs(sandbox: Path) -> None:
    """With no dev server for this checkout, ``status`` says so."""
    status = _frontend_lines(_launcher(sandbox, "status"))

    assert status.startswith("Frontend: Stopped")


def test_start_prints_the_address_the_dev_server_took(
    sandbox: Path, tmp_path: Path
) -> None:
    """``frontend`` prints the port Vite ended up on, not the configured one.

    A stand-in ``npm`` on the PATH starts the stand-in Vite on a port other
    than the configured one, as Vite does when its port is busy.
    """
    port = _free_port()
    fake_bin = tmp_path / "bin"
    fake_bin.mkdir()
    (fake_bin / "npm").write_text(
        f'#!/bin/bash\nexec "{sys.executable}" "$PWD/node_modules/.bin/vite"\n'
    )
    (fake_bin / "npm").chmod(0o755)
    path = f"{fake_bin}{os.pathsep}{os.environ['PATH']}"

    try:
        output = _launcher(sandbox, "frontend", PATH=path, FAKE_VITE_PORT=str(port))
    finally:
        for pid in _pids_listening_on(port):
            os.kill(pid, signal.SIGKILL)

    assert f"http://localhost:{port}" in output


def test_the_dev_server_default_port_matches_config_json() -> None:
    """``config.json`` and the dev server's built-in default name one port."""
    configured = json.loads((REPO_ROOT / "config.json").read_text())["frontend"]["port"]
    source = (REPO_ROOT / "dashboard" / "devServerPort.ts").read_text()
    default = re.search(r"export const DEFAULT_PORT = (\d+)", source)

    assert default is not None and int(default.group(1)) == configured


def test_the_vite_config_hardcodes_no_port() -> None:
    """``vite.config.ts`` takes its port from ``config.json``, not a literal."""
    source = (REPO_ROOT / "dashboard" / "vite.config.ts").read_text()

    assert re.findall(r"\bport:\s*\d+", source) == []
