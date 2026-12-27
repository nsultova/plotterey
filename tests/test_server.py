import re
import time

import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from plotterey.controller import Controller
from plotterey.ebb import Ebb
from plotterey.fake_ebb import FakeBoard
from plotterey.server import create_app

TOKEN = "secret"
SITE = "http://127.0.0.1:7424"
WS = "ws://127.0.0.1:7424/ws"
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 20
PASS = {"pen": {"tip": 0.3, "up": 10, "down": 5}, "color": "#000", "name": "A", "strokes": [[[5, 5], [25, 5]]]}


@pytest.fixture
def site(tmp_path):
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("<title>Plotterey</title>")
    (web / "app.js").write_text("export {}")
    board = FakeBoard(realtime=True)

    def start(key=TOKEN, base=SITE):
        controller = Controller(lambda: Ebb(board), simulated=True)
        app = create_app(controller, TOKEN, web, tmp_path / "data", tmp_path / "personal")
        client = TestClient(app, base_url=base)
        if key:
            client.get("/", params={"key": key})
        return client

    start.board = board
    start.folder = tmp_path
    return start


def receive(socket, wanted, check=lambda m: True):
    for _ in range(2000):
        message = socket.receive_json()
        if message["type"] == wanted and check(message):
            return message
    raise AssertionError(f"no {wanted}")


def test_the_page_opens_with_the_key_and_stays_open_on_reload(site):
    client = site()
    assert "Plotterey" in client.get("/").text
    assert client.get("/web/app.js").status_code == 200
    assert "key" not in str(client.get("/").url)


def test_wrong_or_missing_key_is_refused(site):
    for key in ("wrong", None):
        client = site(key=key)
        for path in ("/", "/web/app.js", "/api/project", "/api/signature"):
            assert client.get(path).status_code == 403
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect(WS):
                pass


def test_other_websites_are_refused(site):
    client = site()
    evil = {"origin": "http://evil.example"}
    assert client.put("/api/project", json={}, headers=evil).status_code == 403
    assert client.get("/", headers={"host": "evil.example"}).status_code == 403
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(WS, headers=evil):
            pass


def test_the_page_may_only_talk_to_itself(site):
    assert "default-src 'self'" in site().get("/").headers["content-security-policy"]


def test_files_outside_the_web_folder_are_not_served(site):
    (site.folder / "private.txt").write_text("x")
    assert site().get("/web/%2e%2e/private.txt").status_code == 404


def test_the_project_survives_a_restart(site):
    assert site().get("/api/project").json() is None
    project = {"canvas": [600, 800], "layers": [{"name": "Blätter"}]}
    empty = site().get("/api/project").headers["etag"]
    saved = site().put("/api/project", json=project, headers={"if-match": empty})
    assert saved.status_code == 204
    assert site().get("/api/project").json() == project
    assert site().get("/api/project").headers["etag"] == saved.headers["etag"] != empty
    assert [p.name for p in (site.folder / "data").iterdir() if p.is_file()] == ["project.json"]


def test_a_stale_tab_cannot_overwrite_newer_work(site):
    client = site()
    old = client.get("/api/project").headers["etag"]
    client.put("/api/project", json={"layers": [1, 2]}, headers={"if-match": old})
    assert client.put("/api/project", json={}, headers={"if-match": old}).status_code == 409
    assert client.put("/api/project", json={}).status_code == 409
    assert client.get("/api/project").json() == {"layers": [1, 2]}


def test_photos_are_kept_by_content(site):
    client = site()
    sha = client.post("/api/photo", content=PNG).json()["sha"]
    reply = client.get(f"/api/photo/{sha}")
    assert (reply.content, reply.headers["content-type"]) == (PNG, "image/png")
    assert client.post("/api/photo", content=b"<script>").status_code == 415
    assert client.get("/api/photo/..%2fproject.json").status_code == 404


def test_the_signature_is_optional(site):
    assert site().get("/api/signature").status_code == 404
    (site.folder / "personal/signature").mkdir(parents=True)
    (site.folder / "personal/signature/signature.svg").write_text("<svg/>")
    assert site().get("/api/signature").text == "<svg/>"
    assert site().get("/api/signature/border").status_code == 404
    (site.folder / "personal/signature/signature-border.svg").write_text("<svg><g/></svg>")
    assert site().get("/api/signature/border").text == "<svg><g/></svg>"


def test_two_tabs_see_the_same_plot_and_only_one_runs(site):
    with site() as client, client.websocket_connect(WS) as one, client.websocket_connect(WS) as two:
        receive(one, "state", lambda m: m["connected"])
        one.send_json({"do": "home"})
        receive(two, "state", lambda m: m["homed"])
        one.send_json({"do": "plan", "passes": [PASS]})
        plan = receive(one, "plan")
        one.send_json({"do": "plot", "id": plan["id"]})
        receive(two, "state", lambda m: m["job"] and m["job"]["state"] == "plotting")
        two.send_json({"do": "plot", "id": plan["id"]})
        assert "already" in receive(two, "error")["text"]
        receive(two, "state", lambda m: m["job"]["state"] == "done")


def test_closing_the_last_tab_lifts_a_lowered_pen(site):
    with site() as client:
        with client.websocket_connect(WS) as socket:
            receive(socket, "state", lambda m: m["connected"])
            socket.send_json({"do": "height", "mm": 5})
            receive(socket, "state", lambda m: m["height"] == 5 and not m["busy"])
        with client.websocket_connect(WS) as socket:
            receive(socket, "state", lambda m: m["height"] == 17)


def test_closing_the_tab_does_not_stop_the_plot(site):
    with site() as client:
        with client.websocket_connect(WS) as socket:
            receive(socket, "state", lambda m: m["connected"])
            socket.send_json({"do": "home"})
            receive(socket, "state", lambda m: m["homed"])
            socket.send_json({"do": "plan", "passes": [PASS]})
            socket.send_json({"do": "plot", "id": receive(socket, "plan")["id"]})
            receive(socket, "state", lambda m: m["job"])
        time.sleep(0.2)
        with client.websocket_connect(WS) as socket:
            receive(socket, "state", lambda m: m["job"]["state"] == "done")
    assert site.board.drawn[0][-1] == (25, 5)


@pytest.mark.parametrize(
    "message", [{"do": "nonsense"}, {"do": "move", "x": "a", "y": 1}, {"do": "move"}, [], {"do": "close"}]
)
def test_nonsense_gets_an_error_and_the_connection_lives(site, message):
    with site() as client, client.websocket_connect(WS) as socket:
        socket.send_json(message)
        assert receive(socket, "error")["text"]
        socket.send_json({"do": "park", "x": 10, "y": 10})
        receive(socket, "state", lambda m: m["park"] == [10, 10])


def test_answers_name_the_request_they_belong_to(site):
    with site() as client, client.websocket_connect(WS) as socket:
        socket.send_json({"do": "resume", "re": 7})
        assert receive(socket, "error")["re"] == 7
        socket.send_json({"do": "plan", "passes": [], "re": 8})
        assert receive(socket, "error")["re"] == 8
        socket.send_json({"do": "plan", "passes": [PASS], "re": 9})
        assert receive(socket, "plan")["re"] == 9
        socket.send_json({"do": "job_plan", "re": 10})
        assert receive(socket, "error")["re"] == 10


def test_changed_files_get_a_new_address(site):
    """Otherwise the browser may mix files it kept from before with new ones."""
    client = site()
    (site.folder / "web/index.html").write_text('<script type="module" src="/web/app.js"></script>')

    def address():
        return re.search(r'src="([^"]+)"', client.get("/").text)[1]

    before = address()
    assert before != "/web/app.js"
    assert client.get(before).text == "export {}"
    assert client.get(before).headers["cache-control"] == "no-cache"
    assert address() == before
    (site.folder / "web/pens.js").write_text("export const changed = 1")
    after = address()
    assert after != before
    # relative imports follow: ./pens.js from the new address is new as well
    assert "changed" in client.get(after.replace("app.js", "pens.js")).text
