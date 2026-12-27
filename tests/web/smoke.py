"""Drive the real interface in headless Chromium against a simulated plotter.

    uv run python tests/web/smoke.py

Each part gets its own server (built with create_app and a FakeBoard), data folder and browser,
and the parts run side by side. Screenshots at 1265 x 655 in both themes are written to a
temporary folder, printed at the end.
"""

import asyncio
import base64
import json
import math
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import zlib
from pathlib import Path

import uvicorn
from websockets.asyncio.client import connect

from plotterey.controller import Controller
from plotterey.ebb import Ebb
from plotterey.fake_ebb import FakeBoard
from plotterey.machine import servo_value
from plotterey.server import create_app

ROOT = Path(__file__).resolve().parents[2]
WEB = ROOT / "plotterey" / "web"
SAMPLES = Path(__file__).resolve().parent / "samples"
CHROMIUM = shutil.which("chromium") or shutil.which("chromium-browser") or shutil.which("google-chrome")
TOKEN = "smoke-test"
WIDTH, HEIGHT = 1265, 655
SHOTS = Path(os.environ.get("PLOTTEREY_SHOTS") or tempfile.gettempdir())
HOME_HINT = "Slide the arm to the back-left corner, then click Home"
SIGNATURE = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40">'
    '<path d="M5 30c10-30 20 10 30-10s15 15 25 0 20-20 30 5" fill="#000"/></svg>'
)
# The same letters, larger and elsewhere, in a frame that is not centred on them.
SIGNATURE_BORDER = SIGNATURE.replace("0 0 120 40", "0 0 400 200").replace(
    '<path d="M5 30', '<path transform="translate(40 20) scale(2)" d="M-10-5H120V45H-10zM5 30')


class Site:
    """A Plotterey server on a free port, with a simulated plotter."""

    def __init__(self, folder: Path, signature: bool):
        self.board = FakeBoard(realtime=True)
        personal = folder / "personal"
        if signature:
            (personal / "signature").mkdir(parents=True)
            (personal / "signature" / "signature.svg").write_text(SIGNATURE)
            (personal / "signature" / "signature-border.svg").write_text(SIGNATURE_BORDER)
        self.data = folder / "data"
        self.hovering: list[list[int]] = []  # parts of board.travels made while aligning, at a height set by eye
        controller = Controller(lambda: Ebb(self.board), simulated=True)
        app = create_app(controller, TOKEN, WEB, self.data, personal)
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        self.url = f"http://127.0.0.1:{listener.getsockname()[1]}/?key={TOKEN}"
        self._server = uvicorn.Server(uvicorn.Config(app, log_level="critical", timeout_graceful_shutdown=1))
        self._thread = threading.Thread(target=self._server.run, kwargs={"sockets": [listener]}, daemon=True)
        self._thread.start()
        while not self._server.started:
            time.sleep(0.02)

    def stop(self) -> None:
        self._server.should_exit = True
        self._thread.join(5)


class Page:
    """One Chromium tab, spoken to through the DevTools protocol."""

    def __init__(self, socket_, process, profile):
        self._socket, self._process, self._profile = socket_, process, profile
        self._ids = 0
        self._waiting: dict[int, asyncio.Future] = {}
        self.errors: list[str] = []
        self._reader = asyncio.create_task(self._read())

    @classmethod
    async def open(cls, folder: Path) -> "Page":
        profile = folder / "chromium"
        process = subprocess.Popen(
            [CHROMIUM, "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu",
             "--disable-extensions", "--disable-component-update", "--disable-background-networking",
             "--remote-debugging-port=0", f"--user-data-dir={profile}",
             f"--window-size={WIDTH},{HEIGHT}", "about:blank"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        port_file = profile / "DevToolsActivePort"
        for _ in range(200):
            if port_file.exists() and port_file.read_text().count("\n") >= 1:
                break
            await asyncio.sleep(0.05)
        port = port_file.read_text().split("\n")[0]
        targets = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list").read())
        url = next(t["webSocketDebuggerUrl"] for t in targets if t["type"] == "page")
        page = cls(await connect(url, max_size=None), process, profile)
        await page.send("Runtime.enable")
        await page.send("Log.enable")
        await page.send("Page.enable")
        await page.send("Emulation.setDeviceMetricsOverride",
                        {"width": WIDTH, "height": HEIGHT, "deviceScaleFactor": 1, "mobile": False})
        return page

    async def _read(self) -> None:
        async for text in self._socket:
            message = json.loads(text)
            if "id" in message and message["id"] in self._waiting:
                self._waiting.pop(message["id"]).set_result(message)
            elif message.get("method") == "Runtime.exceptionThrown":
                self.errors.append(message["params"]["exceptionDetails"].get("exception", {}).get("description", "?"))
            elif message.get("method") == "Log.entryAdded" and message["params"]["entry"]["level"] == "error":
                entry = message["params"]["entry"]
                # No signature is fine, and the failed save is made on purpose and checked on screen.
                if not entry.get("url", "").endswith(("/api/signature", "/api/project")):
                    self.errors.append(f"{entry['text']} {entry.get('url', '')}")
            elif message.get("method") == "Runtime.consoleAPICalled" and message["params"]["type"] == "error":
                self.errors.append(" ".join(str(a.get("value", a.get("description"))) for a in message["params"]["args"]))

    async def send(self, method: str, params: dict | None = None) -> dict:
        self._ids += 1
        future = asyncio.get_running_loop().create_future()
        self._waiting[self._ids] = future
        await self._socket.send(json.dumps({"id": self._ids, "method": method, "params": params or {}}))
        reply = await asyncio.wait_for(future, 20)
        if "error" in reply:
            raise AssertionError(f"{method}: {reply['error']}")
        return reply["result"]

    async def js(self, expression: str):
        result = await self.send("Runtime.evaluate", {"expression": expression, "awaitPromise": True, "returnByValue": True})
        if "exceptionDetails" in result:
            raise AssertionError(f"{expression}: {result['exceptionDetails']}")
        return result["result"].get("value")

    async def wait(self, expression: str, timeout: float = 15, what: str = ""):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            value = await self.js(expression)
            if value:
                return value
            await asyncio.sleep(0.05)
        raise AssertionError(f"waited in vain for {what or expression}; bar says {await self.bar()!r}")

    async def go(self, url: str) -> None:
        await self.send("Page.navigate", {"url": url})
        await self.wait("document.readyState === 'complete' && !!document.querySelector('#gA')")

    async def reload(self) -> None:
        await self.js("location.reload()")
        await asyncio.sleep(0.3)
        await self.wait("document.readyState === 'complete' && !!document.querySelector('#gA')")

    async def click(self, selector: str) -> None:
        found = await self.js(f"""(() => {{ const e = document.querySelector({json.dumps(selector)});
            if (!e) return false; e.dispatchEvent(new MouseEvent('click', {{bubbles: true}})); return true }})()""")
        assert found, f"nothing to click at {selector}"

    async def files(self, paths: list[Path]) -> None:
        document = await self.send("DOM.getDocument")
        node = await self.send("DOM.querySelector", {"nodeId": document["root"]["nodeId"], "selector": "#file"})
        await self.send("DOM.setFileInputFiles", {"nodeId": node["nodeId"], "files": [str(p) for p in paths]})

    async def drag(self, selector: str, dy: float) -> None:
        """Drag with the real mouse, straight down by dy pixels."""
        x, y = await self.js(f"""(() => {{ const r = document.querySelector({json.dumps(selector)}).getBoundingClientRect();
            return [r.x + r.width / 2, r.y + r.height / 2] }})()""")
        mouse = lambda kind, y_, buttons: self.send("Input.dispatchMouseEvent",
                                                    {"type": kind, "x": x, "y": y_, "button": "left", "buttons": buttons, "clickCount": 1})
        await mouse("mousePressed", y, 1)
        for step in range(1, 6):
            await mouse("mouseMoved", y + dy * step / 5, 1)
        await mouse("mouseReleased", y + dy, 0)

    async def escape(self) -> None:
        await self.js("document.body.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}))")

    async def bar(self) -> str:
        return await self.js("document.querySelector('footer').innerText.replace(/\\s+/g, ' ')")

    async def screenshot(self, path: Path) -> None:
        await asyncio.sleep(0.25)
        shot = await self.send("Page.captureScreenshot", {"format": "png"})
        path.write_bytes(base64.b64decode(shot["data"]))

    async def overflow(self) -> list[str]:
        """Things that do not fit: the page itself, panel and bar, and words cut off in the bar."""
        return await self.js("""(() => {
            const bad = [];
            if (document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight) bad.push('page');
            for (const s of ['aside', 'footer', '#pens', '#say', '#est', '#go', '#alt', '#status', 'header', '.orient'])
              for (const e of document.querySelectorAll(s))
                if (e.offsetParent && e.scrollWidth > e.clientWidth + 1) bad.push(s);
            return bad })()""")

    async def close(self) -> None:
        try:
            await self.send("Browser.close")  # a clean exit leaves no temporary files behind
            self._process.wait(5)
        except (AssertionError, TimeoutError, subprocess.TimeoutExpired, ConnectionError):
            self._process.terminate()
            self._process.wait(5)
        self._reader.cancel()
        await self._socket.close()


def check_travels(site) -> None:
    """Over the whole run, the pen never travelled lower than a pen lifts, except while hovering to align."""
    lowest = servo_value(10)  # every pen in these tests lifts at least this high
    skip = {i for start, end in site.hovering for i in range(start, end)}
    low = [(i, servo) for i, (servo, mm) in enumerate(site.board.travels) if mm > 0 and servo < lowest and i not in skip]
    assert not low, f"travelled with the pen low: {low[:5]}"


def hover_start(site) -> None:
    site.hovering.append([len(site.board.travels), 10**9])


def hover_end(site) -> None:
    site.hovering[-1][1] = len(site.board.travels)


async def part(name, signature, test):
    folder = Path(tempfile.mkdtemp(prefix=f"plotterey-{name}-"))
    site = page = None
    try:
        site = Site(folder, signature)
        page = await Page.open(folder)
        page.site = site
        await page.go(site.url)
        await test(site, page, folder)
        assert not page.errors, f"errors in the page: {page.errors}"
        check_travels(site)
        print(f"ok   {name}")
    finally:
        if page:
            await page.close()
        if site:
            site.stop()
        shutil.rmtree(folder, ignore_errors=True)


async def set_home(page):
    await page.wait("document.querySelector('#status').innerText.includes('Simulated')", what="the simulated plotter")
    await page.wait(f"document.querySelector('#pens').innerText.includes({json.dumps(HOME_HINT)})", what="the Home step")
    await page.click("#home")
    await page.wait("!!document.querySelector('#est') && document.querySelector('#est').innerText.includes('about')",
                    what="an estimate once Home is set")


SCREEN_STROKES = """(() => {
    const root = document.querySelector('#scene'), back = root.getScreenCTM().inverse(), out = [];
    for (const use of document.querySelectorAll('#gA use')) {
      const m = back.multiply(use.getScreenCTM()), d = document.querySelector(use.getAttribute('href')).getAttribute('d');
      for (const part of d.split('M').filter(Boolean)) out.push(part.split('L').map(pair => {
        const [x, y] = pair.trim().split(/\\s+/).map(Number), p = new DOMPoint(x, y).matrixTransform(m);
        return [p.x, p.y] }));
    }
    return out })()"""


def near_line(point, lines) -> float:
    best = math.inf
    for line in lines:
        for a, b in zip(line, line[1:]):
            dx, dy = b[0] - a[0], b[1] - a[1]
            share = 0 if not (dx or dy) else max(0, min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / (dx * dx + dy * dy)))
            best = min(best, math.dist(point, (a[0] + share * dx, a[1] + share * dy)))
    return best


async def plot_flow(site, page, folder):
    """Import, Home, preview, plot, pause, continue, swap, reload mid-plot, finish; then compare."""
    await page.files([SAMPLES / "two-pens.svg"])
    await page.wait("document.querySelectorAll('#layers .layer').length === 2", what="two layers, one per colour")
    await set_home(page)
    await page.click("[data-sc='']")  # all layers, not just the one added last
    await page.wait("document.querySelector('#est').innerText.startsWith('2 pens')", what="two pens")
    await page.click("#alt")
    await page.wait("!!document.querySelector('#seek') && document.querySelectorAll('#gI path').length > 0", what="the preview")
    await page.js("(() => { const s = document.querySelector('#seek'); s.value = 1000; s.dispatchEvent(new Event('input', {bubbles: true})) })()")
    clock = await page.wait("(() => { const t = document.querySelector('#clock').innerText.split(' / '); return t[0] === t[1] && t[0] })()",
                            what="the preview at its end")
    assert site.board.drawn == [], "the preview drew something"
    await page.click("#go")  # Done
    await page.wait("document.querySelector('#go').innerText === 'Plot' && !document.querySelector('#go').disabled")
    other = await Page.open(folder / "second")  # a second tab, open before the plot starts
    try:
        await other.go(site.url)
        await page.click("#go")
        await page.wait("document.querySelector('#go').innerText === 'Pause' && !document.querySelector('#go').disabled", what="plotting")
        await other.wait("document.querySelector('#go').innerText === 'Pause' && document.querySelectorAll('#gI path').length > 0",
                         what="the running plot in a second tab")
        assert not other.errors, other.errors
    finally:
        await other.close()
    await asyncio.sleep(0.3)
    log_drag = len(site.board.log)
    await page.click("#pens .sw")  # the owner drags Draw while the plot runs: the pen must not follow, now or later
    await page.wait("!document.querySelector('#wheel').hidden", what="the pen window while plotting")
    await page.drag("#lift [data-g=down] circle", 40)
    await page.escape()
    await page.click("#go")  # Pause
    await page.wait("document.querySelector('#say').innerText === 'Paused'", what="paused")
    assert site.board.pen_up, "paused with the pen down"
    await asyncio.sleep(1)
    heights = [c for c in site.board.log[log_drag:] if c.startswith("SC,11")]
    assert not heights, f"a height wished while plotting was carried out later: {heights}"
    drawn_when_paused = sum(map(len, site.board.drawn))
    await asyncio.sleep(0.4)
    assert sum(map(len, site.board.drawn)) == drawn_when_paused, "drawing went on while paused"
    await page.click("#go")  # Continue
    await page.wait("document.querySelector('#say') && document.querySelector('#say').innerText === 'Swap the pen'", 30, "the pen swap")
    buttons = "[document.querySelector('#alt').innerText, document.querySelector('#go').innerText]"
    marks = "[...document.querySelectorAll('#layers [data-mark]')].map(b => b.getAttribute('aria-pressed'))"
    assert await page.js(buttons) == ["Done", "Next layer"], await page.js(buttons)
    assert await page.js(marks) == ["true", "false"], f"plotted marks at the swap: {await page.js(marks)}"
    await page.screenshot(SHOTS / "plotterey-sand-swap.png")
    assert not await page.overflow(), f"swap: {await page.overflow()}"
    await page.click("#pens .sw")  # the next pen is a brush after all
    await page.wait("!document.querySelector('#wheel').hidden", what="the pen window during the swap")
    await page.click("#pre [data-pre=Brush]")
    await page.js("document.body.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}))")
    log_before = len(site.board.log)
    await page.click("#go")  # Continue with the next pen
    await page.wait("document.querySelector('#go').innerText === 'Pause'", what="the second pen")
    await asyncio.sleep(0.5)
    await page.reload()
    await page.wait("document.querySelector('#go').innerText === 'Pause' && document.querySelectorAll('#gI path').length > 0",
                    what="the job found again after reload, with its lines")
    await page.wait("document.querySelector('#go').innerText === 'Plot'", 30, "the end of the plot")
    lowered = {c for c in site.board.log[log_before:] if c.startswith("SC,5,")}
    assert f"SC,5,{servo_value(5.95)}" in lowered, f"the brush's draw height did not reach the plotter: {lowered}"
    screen = await page.js(SCREEN_STROKES)
    drawn = list(site.board.drawn)
    assert len(drawn) >= 3, f"only {len(drawn)} lines drawn"
    worst = max(near_line(p, screen) for line in drawn for p in line)
    assert worst <= 0.02, f"a drawn point is {worst:.4f} mm from the lines on screen"
    missed = max(near_line(end, drawn) for line in screen for end in (line[0], line[-1]))
    assert missed <= 0.02, f"a line on screen was not drawn ({missed:.4f} mm)"
    corner = min(math.dist(p, (100, 60)) for line in screen for p in line)
    assert corner < 0.01, f"the square is not where the SVG puts it ({corner:.4f} mm)"
    # Marks: what is plotted stays marked, a click puts it back on the list, and All means what is still to plot.
    assert await page.js(marks) == ["true", "true"], f"plotted marks at the end: {await page.js(marks)}"
    await asyncio.sleep(0.8)
    await page.reload()
    await page.wait(f"JSON.stringify({marks}) === '[\"true\",\"true\"]'", what="the marks after a reload")
    await page.click("#layers .layer:nth-child(2) [data-mark]")
    await page.wait("document.querySelector('#est')?.innerText.startsWith('1 pen ')", what="only the layer still to plot")
    await page.click("#layers .layer:nth-child(1) [data-mark]")
    await page.wait("document.querySelector('#est')?.innerText.startsWith('2 pens')", what="both to plot again")
    before = len(site.board.drawn)
    await page.click("#go")
    await page.wait("document.querySelector('#go').innerText === 'Next layer' && !document.querySelector('#go').disabled", 30, "the second swap")
    after_first = len(site.board.drawn)
    assert after_first > before
    await page.click("#alt")  # Done: the rest is for later
    await page.wait("document.querySelector('#go').innerText === 'Plot' && !document.querySelector('#go').disabled", what="ready for the next pick")
    assert await page.js(marks) == ["true", "false"], await page.js(marks)
    await page.wait("document.querySelector('#est')?.innerText.startsWith('1 pen ')", what="the remaining layer")
    assert len(site.board.drawn) == after_first, "Done drew something"
    print(f"     preview {clock}, {len(drawn)} lines drawn, within {worst:.4f} mm of the screen")


async def looks(site, page, folder):
    """Both themes at 1265 x 655: nothing overflows, in the states that have the most words."""
    shots = SHOTS
    await page.wait("document.querySelector('#sigslot .layer') !== null", what="the signature row")
    signature = await page.js("getComputedStyle(document.querySelector('#sigslot .sw')).backgroundColor")
    assert signature == "rgb(122, 20, 32)", signature
    await page.click("#sigslot .name")
    await page.wait("!!document.querySelector('#sigslot [data-fill]') || !!document.querySelector('#sigslot .ctl')")
    assert await page.js("document.querySelector('#sigslot [data-fill=\"\"]')?.getAttribute('aria-pressed')") == "true", "signature not hollow"
    corner = await page.js("(() => { const g = document.querySelector('#gA g[data-l]:last-of-type').getAttribute('transform'); return g })()")
    assert corner.startswith("translate(2"), f"signature not at the bottom right: {corner}"
    await page.click("#sigslot .name")
    await page.wait("document.querySelector('#status').innerText.includes('Simulated')")
    pen_commands = lambda: [c for c in site.board.log if c.split(",")[0] in {"SP", "SC", "SM"}]
    await asyncio.sleep(1.2)  # the plotter is found and its pen lifted
    before = len(pen_commands())
    await page.click("#sigslot .sw")
    await page.wait("!document.querySelector('#wheel').hidden", what="the pen window")
    await asyncio.sleep(0.4)
    assert len(pen_commands()) == before, "opening the pen window moved the pen"
    clipped = await page.js("[...document.querySelectorAll('#lift text')].filter(t => { const b = t.getBBox(); return b.x + b.width > 184 }).length")
    assert not clipped, "a pen height is cut off"
    box = await page.js("(() => { const r = document.querySelector('#wheel').getBoundingClientRect(); return [r.top, innerHeight - r.bottom] })()")
    assert min(box) >= 0, f"the pen window is cut off: {box}"
    await page.screenshot(SHOTS / "plotterey-sand-pen.png")
    await page.js("document.body.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}))")
    await page.click("#theme")
    await page.click("#sigslot .sw")
    await page.wait("!document.querySelector('#wheel').hidden")
    await page.screenshot(SHOTS / "plotterey-dark-pen.png")
    await page.js("document.body.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}))")
    await page.click("#theme")
    await page.click("#sigslot .sw")
    await page.wait("!document.querySelector('#wheel').hidden")
    async def reaches(share, what):
        want = f"SC,4,{servo_value(round(share * 17) / 100)}"
        for _ in range(100):
            if pen_commands()[-1].startswith("SC,11") and [c for c in pen_commands() if c.startswith("SC,4")][-1] == want:
                return
            await asyncio.sleep(0.05)
        raise AssertionError(f"{what}: the pen is not at {share} %: {pen_commands()[-6:]}")

    await page.escape()
    await page.click("#helpbutton")
    await page.wait("document.querySelector('#help').matches(':popover-open')", what="the help")
    box = await page.js("(() => { const r = document.querySelector('#help').getBoundingClientRect(); return [r.left, r.top, innerHeight - r.bottom, innerWidth - r.right] })()")
    assert min(box) >= 0, f"the help is cut off: {box}"
    await page.screenshot(SHOTS / "plotterey-sand-help.png")
    await page.drag("#setupbutton", 0)  # a real click elsewhere closes it, and does its own work too
    await page.wait("!document.querySelector('#help').matches(':popover-open') && !document.querySelector('#setup').hidden", what="the help closed, the panel open")
    await asyncio.sleep(0.3)
    assert len(pen_commands()) == before, "opening the panel moved the pen"
    assert await page.js("document.querySelector('[data-step]').disabled"), "the arrows work before Up or Down is chosen"
    await page.click("[data-pen=down]")
    await reaches(30, "Down")
    await page.click("[data-step='-5']")
    await reaches(25, "5 % lower")
    for _ in range(3):  # faster than the pen can follow
        await page.click("[data-step='5']")
    await reaches(40, "three times 5 % higher")
    assert await page.js("document.querySelector('#percent').innerText") == "40 %"
    await page.click("[data-pen=up]")
    await reaches(60, "Up")
    await page.click("[data-pen=down]")
    await reaches(40, "Down remembers")
    assert not await page.overflow(), f"pen: {await page.overflow()}"
    box = await page.js("(() => { const r = document.querySelector('#setup').getBoundingClientRect(); return [r.top, innerHeight - r.bottom, innerWidth - r.right] })()")
    assert min(box) >= 0, f"the panel is cut off: {box}"
    await page.screenshot(SHOTS / "plotterey-sand-pendown.png")
    await asyncio.sleep(0.6)
    after_test = len(site.board.log)
    await page.escape()
    for _ in range(60):
        if f"SC,4,{servo_value(10.2)}" in site.board.log[after_test:]:
            break
        await asyncio.sleep(0.05)
    else:
        raise AssertionError("the pen did not go up again when the panel closed")
    await page.files([SAMPLES / "shapes.svg", SAMPLES / "two-pens.svg"])
    await page.wait("document.querySelectorAll('#layers .layer').length === 4", what="four layers")
    toast = await page.js("document.querySelector('#toast').innerText")
    assert "Text is skipped" in toast, toast
    assert not await page.js("!!window.leaked"), "a script in an SVG ran"
    for theme in ("sand", "dark"):
        if await page.js("document.documentElement.dataset.theme") != theme:
            await page.click("#theme")
        await page.wait(f"document.querySelector('#pens').innerText.includes({json.dumps(HOME_HINT)})", what="the Home step")
        await page.screenshot(shots / f"plotterey-{theme}-home.png")
        assert not await page.overflow(), f"{theme}, Home step: {await page.overflow()}"
        await page.click("#layers .name")
        await page.screenshot(shots / f"plotterey-{theme}-layer.png")
        assert not await page.overflow(), f"{theme}, layer open: {await page.overflow()}"
        await page.click("#layers .name")
    await page.click("#theme")  # back to sand
    await page.click("#home")
    await page.wait("!!document.querySelector('#est')")
    assert not await page.js("document.querySelector('#gT').textContent.includes('again')")
    await page.wait("document.querySelector('#alt').innerText === 'Preview'")
    assert site.board.motors_on, "cancelled, yet the arm was released"
    await page.click("#alt")
    await page.wait("!!document.querySelector('#seek')", what="the preview")
    await page.screenshot(shots / "plotterey-sand-preview.png")
    assert not await page.overflow(), f"preview: {await page.overflow()}"
    await page.click("#go")
    await page.click("#theme")
    await page.click("#eye")
    await page.screenshot(shots / "plotterey-dark-canvas.png")
    await page.click("#eye")
    # A photo without a size in its name asks for one; the frame keeps the photo's proportions.
    photo = folder / "Untitled.png"
    photo.write_bytes(png(240, 160))
    await page.files([photo])
    await page.wait("document.querySelector('#dlg').open && document.querySelector('#ps rect.fr') !== null", what="the size dialog")
    assert await page.js("document.querySelector('#dok').disabled"), "Use without a size"
    await page.js("(() => { const i = document.querySelector('#dw'); i.value = '45'; i.dispatchEvent(new Event('input', {bubbles: true})) })()")
    assert await page.js("document.querySelector('#dh').value") == "30"
    await page.screenshot(shots / "plotterey-dark-size.png")
    await page.click("#dok")
    await page.wait("document.querySelector('#dim').innerText === '45 × 30 cm'", what="the painting from the dialog")
    # The cable is pulled while the pen is set down by eye, with no plot running.
    seen = []
    site.board.on_command = lambda text: (seen.append(text), any(t.startswith("SC,4,") and t != f"SC,4,{servo_value(17)}" for t in seen[:-1]) and site.board.unplug())
    await page.click("#setupbutton")
    await page.click("[data-pen=down]")
    await page.wait("!document.querySelector('#lifthand').hidden", what="'Lift the pen by hand' outside a plot")
    await page.click("#lifted")
    site.board.on_command = None
    site.board._unplugged = False
    await page.wait(f"document.querySelector('#pens').innerText.includes({json.dumps(HOME_HINT)})", what="the Home step")
    await page.click("#home")
    await page.wait("!!document.querySelector('#est')", what="Home set")
    assert await page.js("document.querySelector('#lifthand').hidden")
    print(f"     screenshots in {shots}")


async def saved(site, page, folder):
    """Work comes back after a reload; without a signature there is no signature row; a failed save shows."""
    assert await page.js("document.querySelectorAll('#sigslot .layer').length") == 0
    await page.files([SAMPLES / "two-pens.svg"])
    await page.wait("document.querySelectorAll('#layers .layer').length === 2")
    await page.click("#layers .name")
    await page.js("(() => { const i = document.querySelector('.ctl input[data-r]'); i.value = 12; i.dispatchEvent(new Event('input', {bubbles: true})) })()")
    await page.click("[data-c=a3]")
    await page.click("#theme")
    await page.click("[data-hide]")
    await asyncio.sleep(0.8)
    before = await page.js("[document.querySelector('#gA').innerHTML, document.querySelector('#layers').innerText, document.querySelector('#dim').innerText]")
    await page.reload()
    await page.wait("document.querySelectorAll('#layers .layer').length === 2", what="the layers back")
    after = await page.js("[document.querySelector('#gA').innerHTML, document.querySelector('#layers').innerText, document.querySelector('#dim').innerText]")
    assert after == before, "the work came back different"
    assert await page.js("document.documentElement.dataset.theme") == "dark"
    assert "29.7 × 42 cm" in after[2] or "42 × 29.7 cm" in after[2], after[2]
    # A photo named with its size becomes a painting of that size, and survives a reload.
    photo = folder / "Garden 30x20cm.png"
    photo.write_bytes(png(300, 200))
    await page.files([photo])
    await page.wait("document.querySelector('#dim').innerText === '30 × 20 cm'", what="the painting's size")
    await page.wait("!!document.querySelector('#photo')", what="the photo row")
    await asyncio.sleep(1.2)
    await page.reload()
    await page.wait("document.querySelector('#dim').innerText === '30 × 20 cm' && !!document.querySelector('#gC image')", what="the painting back")
    # Alignment: hover over the corner, then the edge.
    await page.click("#home")
    await page.wait("!!document.querySelector('#ring')", what="the ring to align")
    await page.click("#go")
    await page.wait("document.querySelector('#say').innerText === 'Not aligned yet'", what="the dry-run offer")
    await page.js("document.body.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}))")
    hover_start(site)
    await page.click("#ring")
    await page.wait("document.querySelector('#pad').style.display === 'block'", what="the alignment pad")
    assert await page.js("document.querySelector('#say').innerText") == "Hover over the corner"
    await page.screenshot(SHOTS / "plotterey-dark-align.png")
    assert not await page.overflow(), f"aligning: {await page.overflow()}"
    start = await page.js("document.querySelector('#hoverheight').innerText")
    await page.click("#lower")
    await page.wait(f"document.querySelector('#hoverheight').innerText !== {json.dumps(start)}", what="a lower pen")
    first = await page.js("document.querySelector('#hoverheight').innerText")
    assert (start, first) == ("17.0 mm", "10.2 mm"), f"the first lower should go to the pen's lift height: {start}, {first}"
    await page.click("#lower")
    await page.wait("document.querySelector('#hoverheight').innerText === '9.5 mm'", what="then half a millimetre")
    lowered = "9.5 mm"
    await page.click("[data-j='1,0']")
    await asyncio.sleep(0.4)
    assert await page.js("document.querySelector('#hoverheight').innerText") == lowered, "a nudge changed the height"
    await page.click("#yes")
    await page.wait("document.querySelector('#say').innerText === 'Hover over the edge'")
    await page.wait("document.querySelector('#pad').style.display === 'block'", what="the pad at the edge")
    await page.click("#yes")
    await page.wait("document.querySelector('#go').innerText === 'Plot' && !document.querySelector('#ring')", what="aligned")
    await asyncio.sleep(0.5)
    hover_end(site)
    assert site.board.drawn == [], "aligning drew something"
    await asyncio.sleep(0.8)
    await page.reload()
    await page.wait("document.querySelector('#status').innerText.includes('Simulated') && !!document.querySelector('#est')",
                    what="the page back, Home still set")
    await asyncio.sleep(0.3)
    assert not await page.js("!!document.querySelector('#ring')"), "the alignment was lost on reload"
    await page.click("#setupbutton")
    await page.click("#free")
    await page.wait(f"document.querySelector('#say')?.innerText === {json.dumps(HOME_HINT)}", what="the Home step again")
    assert not site.board.motors_on, "the arm was not released"
    await page.click("#home")
    await page.wait("!!document.querySelector('#ring')", what="the alignment gone with the new Home")
    # A save that fails is shown.
    site.data.chmod(0o500)
    try:
        await page.click("#theme")
        await page.wait("document.querySelector('#status').innerText.includes('Not saved')", what="'Not saved'")
    finally:
        site.data.chmod(0o700)
    await page.wait("!document.querySelector('#status').innerText.includes('Not saved')", 10, "saving again")
    # Another tab saves in between: this one must not overwrite it, and offers the newer work.
    other = await Page.open(folder / "second")
    try:
        await other.go(site.url)
        await other.wait("document.querySelectorAll('#layers [data-sel]').length === 2")
        await page.click("#theme")
        await asyncio.sleep(0.8)
        theme = json.loads((site.data / "project.json").read_text())["theme"]
        await other.click("[data-hide]")
        await other.wait("document.querySelector('#status').innerText.includes('Changed in another tab')", what="the calm conflict note")
        await other.screenshot(SHOTS / f"plotterey-{await other.js('document.documentElement.dataset.theme')}-conflict.png")
        await other.click("#theme")  # the other theme too; still nothing is saved over the newer work
        await other.screenshot(SHOTS / f"plotterey-{await other.js('document.documentElement.dataset.theme')}-conflict.png")
        assert not await other.overflow(), f"conflict: {await other.overflow()}"
        assert json.loads((site.data / "project.json").read_text())["theme"] == theme, "the other tab overwrote newer work"
        await other.click("#status button")
        await other.wait(f"document.documentElement.dataset.theme === {json.dumps(theme)} && !document.querySelector('#status').innerText.includes('Changed')",
                         what="the newer work loaded")
    finally:
        await other.close()


async def unplugged(site, page, folder):
    """Unplugged while drawing: a full-screen message to lift the pen, then the owner decides."""
    await page.files([SAMPLES / "two-pens.svg"])
    await page.wait("document.querySelectorAll('#layers .layer').length === 2")
    await set_home(page)
    await page.click("#alt")
    await page.wait("document.querySelector('#alt').innerText === 'Dry run'", what="the preview")
    await page.click("#alt")
    await page.wait("document.querySelector('#say')?.innerText === 'Pen lifted, nothing is drawn'", what="the dry run")
    await page.wait("document.querySelector('#go').innerText === 'Plot'", 20, "the end of the dry run")
    assert site.board.drawn == [], "the dry run drew something"
    await page.click("#go")
    await page.wait("document.querySelector('#go').innerText === 'Pause'", what="plotting")
    for _ in range(400):
        if not site.board.pen_up:
            break
        await asyncio.sleep(0.01)
    site.board.unplug()
    await page.wait("!document.querySelector('#lifthand').hidden", what="'Lift the pen by hand'")
    await page.screenshot(SHOTS / "plotterey-sand-lift.png")
    await page.click("#lifted")
    await page.wait("document.querySelector('#lifthand').hidden")
    assert await page.js("document.querySelector('#alt').innerText") == "End"
    await page.screenshot(SHOTS / "plotterey-sand-error.png")
    assert not await page.overflow(), f"error: {await page.overflow()}"
    assert await page.js("document.querySelector('#go').disabled"), "Continue offered without a plotter"
    site.board._unplugged = False  # plugged in again
    await page.wait(f"document.querySelector('#say').innerText === {json.dumps(HOME_HINT)}", what="the Home step after the error")
    drawn = sum(map(len, site.board.drawn))
    await asyncio.sleep(0.5)
    assert sum(map(len, site.board.drawn)) == drawn, "the plot went on by itself"
    site.board.where = (0, 0)  # the owner slides the arm to the back-left corner
    await page.click("#home")
    await page.wait("document.querySelector('#go').innerText === 'Continue' && !document.querySelector('#go').disabled", what="Continue")
    await page.click("#go")
    await page.wait("document.querySelector('#go').innerText === 'Plot'", 30, "the end of the continued plot")
    screen = await page.js(SCREEN_STROKES)
    worst = max(near_line(p, screen) for line in site.board.drawn for p in line)
    assert worst <= 0.02, f"after continuing, a drawn point is {worst:.4f} mm off"
    # Abort: at no moment are both buttons out of use.
    await page.click("#go")
    await page.wait("document.querySelector('#go').innerText === 'Pause'", what="plotting again")
    await asyncio.sleep(0.5)
    await page.click("#alt")  # Abort
    for _ in range(80):
        both = await page.js("document.querySelector('#go').disabled && document.querySelector('#alt').disabled")
        assert not both, "both buttons disabled after Abort"
        if await page.js("document.querySelector('#go').innerText === 'Plot'"):
            break
        await asyncio.sleep(0.03)
    await page.wait("document.querySelector('#go').innerText === 'Plot'", 10, "the plot ended")


async def nudges(page, button: str, times: int) -> None:
    for _ in range(times):
        await page.click(f"[data-j='{button}']")
    await asyncio.sleep(0.4)


async def align(page, right: int, down: int, edge: int) -> None:
    """Hover over the corner, moved by whole mm, then over the edge, moved up or down."""
    site = page.site
    hover_start(site)
    await page.wait("document.querySelector('#pad').style.display === 'block'", what="the alignment pad")
    await nudges(page, "1,0", right)
    await nudges(page, "0,1", down)
    await page.click("#yes")
    await page.wait("document.querySelector('#say').innerText === 'Hover over the edge'")
    await page.wait("document.querySelector('#pad').style.display === 'block'", what="the pad at the edge")
    await nudges(page, "0,1" if edge > 0 else "0,-1", abs(edge))
    await page.click("#yes")
    await asyncio.sleep(0.5)
    hover_end(site)


async def realign(site, page, folder):
    """Unplugged mid-line on an aligned painting; Home, align differently, continue: lines land where the screen shows them."""
    photo = folder / "Field 30x20cm.png"
    photo.write_bytes(png(300, 200))
    await page.files([photo])
    await page.wait("document.querySelector('#dim').innerText === '30 × 20 cm'", what="the painting")
    await page.files([SAMPLES / "two-pens.svg"])
    await page.wait("document.querySelectorAll('#layers [data-sel]').length === 2")
    await page.click("[data-sc='']")
    await page.wait("document.querySelector('#status').innerText.includes('Simulated')")
    await page.click("#home")
    await page.wait("!!document.querySelector('#ring')", what="the ring to align")
    await page.click("#ring")
    await align(page, right=5, down=3, edge=2)
    await page.wait("document.querySelector('#go').innerText === 'Plot' && !document.querySelector('#ring')", what="aligned")
    first = await page.js(SCREEN_STROKES)
    await page.click("#go")
    await page.wait("document.querySelector('#go').innerText === 'Pause'", what="plotting")
    # Paused, then Home set again: the painting must be aligned again before it can continue.
    await asyncio.sleep(0.4)
    await page.click("#go")
    await page.wait("document.querySelector('#say')?.innerText === 'Paused'", what="paused")
    await page.click("#setupbutton")
    await page.click("#free")
    await page.wait(f"document.querySelector('#say').innerText === {json.dumps(HOME_HINT)}", what="the Home step")
    site.board.where = (0, 0)
    await page.click("#home")
    await page.wait("document.querySelector('#go').innerText === 'Align' && !document.querySelector('#go').disabled",
                    what="Align, not Continue, for the paused painting")
    await page.click("#go")
    await align(page, right=5, down=3, edge=2)
    await page.wait("document.querySelector('#go').innerText === 'Continue' && !document.querySelector('#go').disabled", what="Continue")
    await page.click("#go")
    await page.wait("document.querySelector('#go').innerText === 'Pause'", what="plotting again")
    for _ in range(600):  # unplug in the middle of a line
        if not site.board.pen_up and site.board.drawn and len(site.board.drawn[-1]) > 3:
            break
        await asyncio.sleep(0.01)
    site.board.unplug()
    await page.wait("!document.querySelector('#lifthand').hidden", what="'Lift the pen by hand'")
    await page.click("#lifted")
    before = len(site.board.drawn)
    site.board._unplugged = False
    site.board.where = (0, 0)  # slid back to the corner by hand
    await page.wait(f"document.querySelector('#say').innerText === {json.dumps(HOME_HINT)}", what="the Home step")
    await page.click("#home")
    await page.wait("document.querySelector('#go').innerText === 'Align' && !document.querySelector('#go').disabled", what="Align")
    await page.screenshot(SHOTS / "plotterey-sand-realign.png")
    assert not await page.overflow(), f"align again: {await page.overflow()}"
    await page.click("#go")
    await align(page, right=2, down=7, edge=-4)
    await page.wait("document.querySelector('#go').innerText === 'Continue' && !document.querySelector('#go').disabled", what="Continue")
    await page.click("#go")
    await page.wait("document.querySelector('#say')?.innerText === 'Swap the pen'", 30, "the pen swap")
    ink = await page.js("""[...document.querySelectorAll('#gI > g > path')].filter(e => e.getAttribute('stroke-dasharray') === 'none')
        .flatMap(e => e.getAttribute('d').split('M').filter(Boolean).map(l => l.split('L').map(p => p.trim().split(' ').map(Number))))""")
    work = await page.js(SCREEN_STROKES)
    shown = max(near_line(p, work) for line in ink for p in line)
    assert shown <= 0.02, f"the plan's lines are not shown where the work is now ({shown:.4f} mm)"
    await page.click("#go")
    await page.wait("document.querySelector('#go').innerText === 'Plot'", 40, "the end of the plot")
    screen = await page.js(SCREEN_STROKES)
    after = [p for line in site.board.drawn[before:] for p in line]
    assert after, "nothing drawn after continuing"
    worst = max(near_line(p, screen) for p in after)
    assert worst <= 0.02, f"after aligning again, a drawn point is {worst:.4f} mm from the work on screen"
    assert max(near_line(p, first) for p in after) > 1, "the new alignment made no difference"
    print(f"     realigned: {len(after)} points within {worst:.4f} mm of the screen")


async def traced(site, page, folder):
    """A PNG becomes a layer: line, hollow or filled, kept after a reload, and saved as an SVG that lands in the same place."""
    drawing = folder / "Ring.png"
    drawing.write_bytes(ring_png(300, 400))
    await page.files([drawing])
    await page.wait("document.querySelector('#dlg').open", what="the photo window as before")
    for theme in ("light", "dark"):
        await page.js(f"document.documentElement.dataset.theme = '{theme}'")
        await page.screenshot(SHOTS / f"plotterey-{theme}-convert.png")
    await page.click("#tr")
    await page.wait("document.querySelectorAll('#layers .layer').length === 1", what="the traced layer")
    assert not await page.js("document.querySelector('#dlg').open")
    assert await page.js("!document.querySelector('#gC image')"), "the drawing became a painting"
    assert await page.js("document.querySelector('#dim').innerText") == "21 × 29.7 cm"
    pressed = "document.querySelector('.fill [aria-pressed=true]').innerText"
    lines = "document.querySelector('#cache path').getAttribute('d')"
    assert await page.js(pressed) == "Line"
    middle = await page.js(lines)
    assert middle.count("M") == 1, middle[:200]
    await page.screenshot(SHOTS / "plotterey-dark-traced.png")
    assert not await page.overflow(), f"traced: {await page.overflow()}"
    outside = await page.js("[...document.querySelectorAll('.fill button')].filter(b => { const r = b.getBoundingClientRect(); return r.width < 10 || r.right > document.querySelector('.ctl').getBoundingClientRect().right + 1 }).length")
    assert outside == 0, "buttons of the traced layer are cut off"
    await page.click("[data-fill='']")
    assert await page.js(pressed) == "Hollow"
    assert (await page.js(lines)).count("M") == 2
    await page.click("[data-fill='1']")
    assert await page.js(pressed) == "Filled"
    assert (await page.js(lines)).count("M") > 10
    await page.click("[data-fill=line]")
    assert await page.js(lines) == middle
    await asyncio.sleep(0.8)
    await page.reload()
    await page.wait("document.querySelectorAll('#layers .layer').length === 1", what="the traced layer back")
    assert await page.js(pressed) == "Line" and await page.js(lines) == middle
    await page.send("Browser.setDownloadBehavior", {"behavior": "allow", "downloadPath": str(folder)})
    await page.click("[data-save]")
    saved_file = folder / "Ring.svg"
    for _ in range(100):
        if saved_file.exists():
            break
        await asyncio.sleep(0.05)
    box = "(() => { const b = document.querySelector('#gA [data-l]:last-child, #gA').getBoundingClientRect(); return [b.x, b.y, b.width, b.height] })()"
    before = await page.js(box)
    await page.click("[data-del]")
    await page.wait("document.querySelectorAll('#layers .layer').length === 0")
    await page.files([saved_file])
    await page.wait("document.querySelectorAll('#layers .layer').length === 1", what="the saved SVG")
    assert not await page.js("!!document.querySelector('[data-save], [data-fill=line]')"), "an ordinary layer changed"
    await page.wait("!!document.querySelector('#gA').innerHTML")
    after = await page.js(box)
    # The traced frame goes round the line's outside, the saved one along its middle: same centre, one line narrower.
    for k in (0, 1):
        assert abs(before[k] + before[k + 2] / 2 - after[k] - after[k + 2] / 2) < 0.3, f"the saved SVG lies elsewhere: {before} {after}"
        assert 0 < before[k + 2] - after[k + 2] < 4, f"the saved SVG has another size: {before} {after}"
    blank = folder / "Blank.png"
    blank.write_bytes(ring_png(60, 60, radius=0))
    await page.files([blank])
    await page.wait("document.querySelector('#dlg').open")
    await page.click("#tr")
    await page.wait("document.querySelector('#toast').innerText.includes('No drawing found')")
    assert await page.js("document.querySelectorAll('#layers .layer').length") == 1


async def uses(site, page, folder):
    """Right click: print, don't print, background. The photo is a background and can be converted from there."""
    await page.files([SAMPLES / "two-pens.svg"])
    await page.wait("document.querySelectorAll('#layers .layer').length === 2")
    menu = lambda selector: page.js(f"""(() => {{ const e = document.querySelector({json.dumps(selector)}), r = e.getBoundingClientRect();
        e.dispatchEvent(new MouseEvent('contextmenu', {{bubbles: true, cancelable: true, clientX: r.x + 5, clientY: r.y + 5}})) }})()""")
    await set_home(page)
    await page.click(".scope [data-sc='']")
    await page.wait("document.querySelector('#est')?.innerText.startsWith('2 pens')", what="two pens")
    await menu("#layers .name")
    assert await page.js("[...document.querySelectorAll('#menu button')].map(b => b.innerText.trim()).join()") == "Print,Don’t print,Background"
    assert await page.js("document.querySelector('#menu [aria-checked=true]').innerText.trim()") == "Print"
    await page.screenshot(SHOTS / "plotterey-light-menu.png")
    await page.click("#menu [data-use=skip]")
    assert await page.js("document.querySelector('#menu').hidden")
    await page.wait("document.querySelector('#est')?.innerText.startsWith('1 pen ')", what="one pen left")
    # Escape and a click elsewhere close it without a change.
    await menu("#gA [data-l]")
    await page.escape()
    assert await page.js("document.querySelector('#menu').hidden")
    # The real right button: the menu opens, and the layer does not stick to the mouse.
    x, y = await page.js("(() => { const r = document.querySelector('#gA [data-l]').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })()")
    place = await page.js("document.querySelector('#gA').innerHTML")
    for kind, px, held in (("mousePressed", x, 2), ("mouseReleased", x, 0), ("mouseMoved", x + 40, 0)):
        await page.send("Input.dispatchMouseEvent", {"type": kind, "x": px, "y": y, "button": "right" if held or kind != "mouseMoved" else "none", "buttons": held, "clickCount": 1})
    await asyncio.sleep(0.2)
    assert not await page.js("document.querySelector('#menu').hidden"), "the right button opened no menu"
    assert await page.js("document.querySelector('#gA').innerHTML") == place, "the right button moved a layer"
    await page.escape()
    # A background; then nothing is left to plot.
    await menu("#layers .layer:last-child .name")
    await page.click("#menu [data-use=background]")
    await page.wait("document.querySelector('#go').disabled && document.querySelector('#alt').disabled", what="nothing to plot")
    await asyncio.sleep(0.8)
    await page.reload()
    await page.wait("document.querySelectorAll('#layers .layer [data-use=print]').length === 2", what="both states back")
    assert await page.js("document.querySelector('#gA [data-l]').getAttribute('pointer-events')") == "none", "the background is not lowest"
    await page.click("#layers [data-use=print]")
    await page.wait("!document.querySelector('#alt').disabled", what="printing again")
    # The photo.
    photo = folder / "Ring 30x40cm.png"
    photo.write_bytes(ring_png(300, 400))
    await page.files([photo])
    await page.wait("!!document.querySelector('[data-photo] .kept')", what="the photo marked as background")
    await menu("[data-photo] #photo")
    for theme in ("light", "dark"):
        await page.js(f"document.documentElement.dataset.theme = '{theme}'")
        await page.screenshot(SHOTS / f"plotterey-{theme}-background.png")
    assert not await page.overflow(), f"background: {await page.overflow()}"
    await page.click("#menu [data-convert]")
    await page.wait("document.querySelectorAll('#layers [data-layer]').length === 3", what="the converted photo")
    assert await page.js("!!document.querySelector('#gC image')"), "the photo went away"


async def details(site, page, folder):
    """The signature's border, and zooming and moving the table view."""
    letters = """(() => { const u = document.querySelector('#gA use'), d = document.querySelector(u.getAttribute('href'));
        const paths = d.getAttribute('d').split('M').filter(Boolean).map(p => p.split(/[^-\\d.e]+/).filter(Boolean).map(Number));
        const m = document.querySelector('#gA').getScreenCTM().inverse().multiply(u.getScreenCTM());
        const boxes = paths.map(v => { const q = []; for (let i = 0; i + 1 < v.length; i += 2) q.push(new DOMPoint(v[i], v[i + 1]).matrixTransform(m));
          const x = q.map(p => p.x), y = q.map(p => p.y); return [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)] });
        return boxes.sort((a, b) => (a[2] - a[0]) - (b[2] - b[0])) })()"""
    near = lambda a, b, by=0.1: all(abs(p - q) < by for p, q in zip(a, b))
    await page.wait("!!document.querySelector('#sigslot .layer')")
    await page.click("#sigslot .name")
    await page.wait("!!document.querySelector('[data-border]')", what="the border button")
    plain = await page.js(letters)
    assert len(plain) == 1, plain
    await page.click("[data-border]")
    framed = await page.js(letters)
    assert len(framed) == 2 and near(framed[0], plain[0]), f"the letters moved: {plain}, {framed}"
    assert not await page.overflow(), await page.overflow()
    await page.screenshot(SHOTS / "plotterey-sand-border.png")
    await asyncio.sleep(0.8)
    await page.reload()
    await page.wait("!!document.querySelector('#sigslot .layer')", what="the signature row")
    await page.click("#sigslot .name")
    await page.wait("document.querySelector('[data-border]')?.getAttribute('aria-pressed') === 'true'", what="the border back after a reload")
    assert near((await page.js(letters))[0], plain[0]), "the letters moved in a reload"
    await page.click("[data-border]")
    assert near((await page.js(letters))[0], plain[0], 0.01), "the letters did not come back"

    box = "document.querySelector('#scene').getAttribute('viewBox').split(',').map(Number)"
    whole = await page.js(box)
    under = "(() => { const p = new DOMPoint(700, 300).matrixTransform(document.querySelector('#scene').getScreenCTM().inverse()); return [p.x, p.y] })()"
    await page.click("#zoomin")
    await page.click("#zoomin")
    closer = await page.js(box)
    assert abs(whole[2] / closer[2] - 1.5625) < 0.001, (whole, closer)
    point = await page.js(under)
    wheel = lambda dy: page.send("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": 700, "y": 300, "deltaX": 0, "deltaY": dy})
    await wheel(-100)
    await page.wait(f"{box}[2] < {closer[2]} - 1", what="the wheel to zoom")
    assert near(await page.js(under), point, 0.5), "the wheel did not zoom at the mouse"
    before = await page.js(box)
    mouse = lambda kind, x, y: page.send("Input.dispatchMouseEvent", {"type": kind, "x": x, "y": y, "button": "left", "buttons": int(kind != "mouseReleased"), "clickCount": 1})
    await mouse("mousePressed", 700, 300)
    await mouse("mouseMoved", 670, 280)
    await mouse("mouseMoved", 660, 270)
    await mouse("mouseReleased", 660, 270)
    after = await page.js(box)
    unit = before[2] / await page.js("document.querySelector('#scene').clientWidth")
    assert near(after[:2], [before[0] + 40 * unit, before[1] + 30 * unit], 0.5), f"the table did not follow the mouse: {before}, {after}"
    assert await page.js("!!document.querySelector('#sigslot .ctl')"), "moving the table dropped the selection"
    await page.screenshot(SHOTS / "plotterey-sand-zoom.png")
    for _ in range(12):
        await page.click("#zoomin")
    assert await page.js("document.querySelector('#zoomin').disabled")
    for _ in range(12):
        await page.click("#zoomout")
    assert abs((await page.js(box))[2] / whole[2] - 1.25) < 0.001 and await page.js("document.querySelector('#zoomout').disabled")
    await page.click("#zoomin")
    assert near(await page.js(box), whole, 0.01), "the whole view did not come back"


def ring_png(width: int, height: int, radius: float = 80) -> bytes:
    """A thin black ring on white, a little above the middle."""
    dark = lambda x, y: radius and abs(math.hypot(x - width / 2, y - height * 0.4) - radius) < 1.3
    rows = b"".join(b"\0" + b"".join(b"\0\0\0" if dark(x, y) else b"\xff" * 3 for x in range(width)) for y in range(height))
    return packed_png(width, height, rows)


def png(width: int, height: int) -> bytes:
    rows = b"".join(b"\0" + bytes([180, 150 + (y % 60), 120]) * width for y in range(height))
    return packed_png(width, height, rows)


def packed_png(width: int, height: int, rows: bytes) -> bytes:
    chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


async def main() -> int:
    if not CHROMIUM:
        print("Chromium is needed for this test")
        return 1
    started = time.monotonic()
    results = await asyncio.gather(
        part("plot", False, plot_flow),
        part("looks", True, looks),
        part("saved", False, saved),
        part("unplugged", False, unplugged),
        part("realign", False, realign),
        part("traced", False, traced),
        part("uses", False, uses),
        part("details", True, details),
        return_exceptions=True,
    )
    failed = [r for r in results if isinstance(r, BaseException)]
    for failure in failed:
        print("FAIL", repr(failure)[:600])
    print(f"{len(results) - len(failed)} of {len(results)} parts passed in {time.monotonic() - started:.0f} s")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
