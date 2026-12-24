import json
import threading
import time

import uvicorn

from plotterey.__main__ import already_running, listen
from plotterey.controller import Controller
from plotterey.server import create_app


def test_a_second_start_finds_the_first(tmp_path):
    (tmp_path / "web").mkdir()
    (tmp_path / "web/index.html").write_text("hi")
    listener = listen()
    url = f"http://127.0.0.1:{listener.getsockname()[1]}/?key=abc"
    note = tmp_path / "running.json"
    app = create_app(Controller(lambda: None), "abc", tmp_path / "web", tmp_path / "data", tmp_path / "personal")
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]})
    assert already_running(note) is None
    thread.start()
    try:
        while not server.started:
            time.sleep(0.01)
        note.write_text(json.dumps({"url": url}))
        assert already_running(note) == url
        note.write_text(json.dumps({"url": url + "wrong"}))
        assert already_running(note) is None
    finally:
        server.should_exit = True
        thread.join(10)
    note.write_text(json.dumps({"url": url}))
    assert already_running(note) is None
