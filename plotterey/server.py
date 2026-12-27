"""The local web server: the page, saved work, and a live connection to the plotter."""

import asyncio
import contextlib
import hashlib
import hmac
import json
import logging
import re
from pathlib import Path
from urllib.parse import urlsplit

from starlette.applications import Starlette
from starlette.requests import HTTPConnection
from starlette.responses import HTMLResponse, PlainTextResponse, RedirectResponse, Response
from starlette.routing import Mount, Route, WebSocketRoute
from starlette.staticfiles import StaticFiles
from starlette.websockets import WebSocket, WebSocketDisconnect

from plotterey.controller import Controller, Refused
from plotterey.ebb import EbbError
from plotterey.machine import NotHomed, OutOfReach, PositionLost
from plotterey.store import Store, version

COOKIE = "plotterey"
LOCAL = {"127.0.0.1", "localhost"}
POLICY = (
    "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; "
    "object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
)
UPDATES_PER_SECOND = 30
log = logging.getLogger("plotterey")


def edition(web: Path) -> str:
    """A name for the interface files as they are now."""
    digest = hashlib.sha256()
    for file in sorted(p for p in web.rglob("*") if p.is_file()):
        digest.update(f"{file.relative_to(web)} {file.stat().st_mtime_ns} {file.stat().st_size}".encode())
    return digest.hexdigest()[:12]


class FreshFiles(StaticFiles):
    """After an update the browser must not mix old files with new ones.

    The page asks for its files under the current edition's name, so changed files have a new address.
    """

    def get_path(self, scope) -> str:
        return re.sub(r"^edition-[0-9a-f]+/", "", super().get_path(scope))

    def file_response(self, *args, **kwargs):
        reply = super().file_response(*args, **kwargs)
        reply.headers["cache-control"] = "no-cache"
        return reply


class Gate:
    """Lets in only this computer's own Plotterey page, not other websites."""

    def __init__(self, app, token: str):
        self.app = app
        self.token = token

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan" or self._welcome(scope):
            return await self.app(scope, receive, send)
        if scope["type"] == "websocket":
            return await WebSocket(scope, receive, send).close(1008)
        await PlainTextResponse("Please open Plotterey again.", 403)(scope, receive, send)

    def _welcome(self, scope) -> bool:
        request = HTTPConnection(scope)
        host = request.headers.get("host", "")
        origin = request.headers.get("origin")
        if urlsplit(f"//{host}").hostname not in LOCAL:
            return False
        if origin is not None and urlsplit(origin).netloc != host:
            return False
        key = request.cookies.get(COOKIE) or ""
        if scope["type"] == "http" and scope["path"] == "/" and "key" in request.query_params:
            key = request.query_params["key"]
        return hmac.compare_digest(key.encode(), self.token.encode())


def _commands(controller: Controller) -> dict:
    return {
        "home": lambda m: controller.home(),
        "release": lambda m: controller.release(),
        "move": lambda m: controller.move(float(m["x"]), float(m["y"]), m.get("hover") is True),
        "height": lambda m: controller.height(float(m["mm"])),
        "test_pen": lambda m: controller.test_pen(m["pen"]),
        "park": lambda m: controller.park(float(m["x"]), float(m["y"])),
        "plot": lambda m: controller.plot(int(m["id"]), m.get("placement")),
        "dry_run": lambda m: controller.dry_run(m["outlines"]),
        "pause": lambda m: controller.pause(),
        "resume": lambda m: controller.resume(m.get("placement"), m.get("pens")),
        "abort": lambda m: controller.abort(),
    }


class Session:
    """One open tab."""

    def __init__(self, socket: WebSocket, controller: Controller):
        self._socket = socket
        self._controller = controller
        self._commands = _commands(controller)
        self._sending = asyncio.Lock()
        self._tasks: set[asyncio.Task] = set()

    async def run(self) -> None:
        await self._socket.accept()
        self._start(self._report())
        try:
            while True:
                self._start(self._handle(await self._socket.receive_text()))
        except WebSocketDisconnect:
            pass
        finally:
            for task in self._tasks:
                task.cancel()

    def _start(self, work) -> None:
        task = asyncio.create_task(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _send(self, message: dict) -> None:
        async with self._sending:
            await self._socket.send_text(json.dumps(message))

    async def _report(self) -> None:
        last = None
        while True:
            state = self._controller.state()
            if state != last:
                await self._send({"type": "state", **state})
                last = state
            await asyncio.sleep(1 / UPDATES_PER_SECOND)

    async def _handle(self, text: str) -> None:
        re = None  # lets the page match an answer to its request
        try:
            message = json.loads(text)
            re = message.get("re")
            if message["do"] in {"plan", "job_plan"}:
                if message["do"] == "plan":
                    plan = await asyncio.to_thread(self._controller.plan, message["passes"])
                else:
                    plan = await asyncio.to_thread(self._controller.job_plan)
                await self._send({"type": "plan", "re": re, **plan})
                return
            future = self._commands[message["do"]](message)
            if future is not None:
                await asyncio.shield(asyncio.wrap_future(future))
        except (Refused, EbbError, NotHomed, OutOfReach, PositionLost) as error:
            await self._send({"type": "error", "re": re, "text": str(error)})
        except WebSocketDisconnect:
            pass
        except Exception:
            log.exception("could not handle a message")
            await self._send({"type": "error", "re": re, "text": "Something went wrong"})


def create_app(controller: Controller, token: str, web: Path, data: Path, personal: Path) -> Starlette:
    store = Store(data)

    async def page(request):
        if "key" in request.query_params:
            reply = RedirectResponse("/", 303)
            reply.set_cookie(COOKIE, token, httponly=True, samesite="strict")
            return reply
        text = (web / "index.html").read_text().replace('"/web/', f'"/web/edition-{edition(web)}/')
        return HTMLResponse(text, headers={"content-security-policy": POLICY, "cache-control": "no-store"})

    async def signature(request):
        name = "signature-border.svg" if request.url.path.endswith("/border") else "signature.svg"
        file = personal / "signature" / name
        if not file.exists():
            return Response(status_code=404)
        return PlainTextResponse(file.read_text())

    async def project(request):
        if request.method == "GET":
            text = store.load()
            return Response(text, media_type="application/json", headers={"etag": version(text)})
        text = await request.body()
        try:
            saved = await asyncio.to_thread(store.save, text, request.headers.get("if-match"))
        except ValueError:
            return Response(status_code=400)
        if not saved:
            return Response(status_code=409)  # another tab saved in the meantime
        return Response(status_code=204, headers={"etag": version(text)})

    async def add_photo(request):
        sha = await asyncio.to_thread(store.add_photo, await request.body())
        if not sha:
            return Response(status_code=415)
        return Response(json.dumps({"sha": sha}), media_type="application/json")

    async def photo(request):
        found = store.photo(request.path_params["sha"])
        if not found:
            return Response(status_code=404)
        return Response(found[0], media_type=found[1], headers={"x-content-type-options": "nosniff"})

    open_tabs = set()

    async def live(socket):
        open_tabs.add(socket)
        try:
            await Session(socket, controller).run()
        finally:
            open_tabs.discard(socket)
            if not open_tabs:
                controller.unwatched()

    @contextlib.asynccontextmanager
    async def lifespan(app):
        async def look_after():
            while True:
                try:
                    await asyncio.to_thread(controller.tick)
                except Exception:
                    log.exception("could not look after the connection")  # and try again
                await asyncio.sleep(1)

        await asyncio.to_thread(store.forget_unused_photos)
        task = asyncio.create_task(look_after())
        yield
        task.cancel()
        await asyncio.to_thread(controller.close)

    app = Starlette(
        routes=[
            Route("/", page),
            Route("/api/signature", signature),
            Route("/api/signature/border", signature),
            Route("/api/project", project, methods=["GET", "PUT"]),
            Route("/api/photo", add_photo, methods=["POST"]),
            Route("/api/photo/{sha}", photo),
            WebSocketRoute("/ws", live),
            Mount("/web", FreshFiles(directory=web)),
        ],
        lifespan=lifespan,
    )
    app.add_middleware(Gate, token=token)
    return app
