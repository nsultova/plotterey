"""Start Plotterey and open it in the browser."""

import argparse
import http.client
import json
import os
import secrets
import socket
import sys
import threading
import webbrowser
from pathlib import Path
from urllib.parse import urlsplit

import uvicorn

from plotterey.controller import Controller
from plotterey.ebb import Ebb, EbbError, find_port, open_port
from plotterey.fake_ebb import FakeBoard
from plotterey.server import create_app

HERE = Path(__file__).parent
PORT = 7424


def data_folder() -> Path:
    base = os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share"
    return Path(base) / "plotterey"


def check(path: str | None) -> int:
    """Read version, voltage and status. Moves nothing."""
    path = path or find_port()
    if not path:
        print("No plotter found. Check the USB cable and the power plug.")
        return 1
    board = open_port(path)
    volts = int(board.query("QC").split(",")[1]) / 1023 * 3.3 * 9.2 + 0.3
    print(f"Plotter at {path}")
    print("Firmware", ".".join(map(str, board.version)))
    print(f"Motor power about {volts:.1f} V")
    print("Step counters", board.query("QS"))
    board.close()
    return 0


def already_running(note: Path) -> str | None:
    """The address of a Plotterey that is open already."""
    try:
        url = json.loads(note.read_text())["url"]
        parts = urlsplit(url)
        connection = http.client.HTTPConnection(parts.hostname, parts.port, timeout=1)
        connection.request("GET", f"{parts.path}?{parts.query}")
        welcome = connection.getresponse().status == 303
        connection.close()
        return url if welcome else None
    except (OSError, ValueError, KeyError, http.client.HTTPException):
        return None


def listen() -> socket.socket:
    listener = socket.socket()
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        listener.bind(("127.0.0.1", PORT))
    except OSError:
        listener.bind(("127.0.0.1", 0))
    return listener


def main() -> int:
    options = argparse.ArgumentParser(prog="plotterey", description=__doc__)
    options.add_argument("--simulate", action="store_true", help="use a simulated plotter")
    options.add_argument("--check", action="store_true", help="read the plotter's status, move nothing")
    options.add_argument("--port", help="the plotter's port, if it is not found by itself")
    options.add_argument("--no-browser", action="store_true")
    args = options.parse_args()

    if args.check:
        try:
            return check(args.port)
        except EbbError as error:
            print(error)
            return 1

    data = data_folder() / "simulated" if args.simulate else data_folder()
    data.mkdir(parents=True, exist_ok=True)
    note = data / "running.json"
    if url := already_running(note):
        print("Plotterey is already open:", url)
        if not args.no_browser:
            webbrowser.open(url)
        return 0

    if args.simulate:
        board = FakeBoard(realtime=True)
        controller = Controller(lambda: Ebb(board), simulated=True)
    else:

        def open_board():
            path = args.port or find_port()
            return open_port(path) if path else None

        controller = Controller(open_board)

    token = secrets.token_urlsafe(24)
    listener = listen()
    url = f"http://127.0.0.1:{listener.getsockname()[1]}/?key={token}"
    app = create_app(controller, token, HERE / "web", data, HERE.parent / "personal")
    note.touch(mode=0o600)
    note.write_text(json.dumps({"url": url}))
    print("Plotterey:", url, flush=True)
    print("Press Ctrl+C to quit.", flush=True)
    if not args.no_browser:
        threading.Timer(0.7, webbrowser.open, [url]).start()
    try:
        config = uvicorn.Config(app, log_level="warning", timeout_graceful_shutdown=2)
        uvicorn.Server(config).run(sockets=[listener])
    except KeyboardInterrupt:
        pass
    finally:
        note.unlink(missing_ok=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
