"""A simulated board, for tests and for using Plotterey without a plotter."""

import math
import time

from plotterey.motion import Point, from_steps

_MAX_RATE = 25000


class FakeBoard:
    """Understands the commands Plotterey uses and records what a pen would have drawn.

    `steps` are the board's own counters. `where` is the real arm position, which survives
    the counters being zeroed. With realtime, moves take as long as on the real board.
    """

    def __init__(self, version: tuple[int, int, int] = (2, 8, 1), realtime: bool = False):
        self.version = version
        self.realtime = realtime
        self.steps = (0, 0)
        self.where = (0, 0)
        self.motors_on = False
        self.pen_up = True
        self.servo_up, self.servo_down = 22565, 15302
        self.servo = self.servo_up
        self.drawn: list[list[Point]] = []
        self.travels: list[tuple[int, float]] = []  # servo value and mm, for moves with the pen up
        self.garble: str | None = None  # answer the next voltage query with this instead
        self.log: list[str] = []
        self.leftover = b""  # unfinished text from before, in front of the first command
        self.on_command = None  # called with each command text, before it runs
        self._replies: list[bytes] = []
        self._unplugged = self._no_power = self._button = False
        self._busy_until = 0.0

    # What can happen to a real plotter

    def unplug(self) -> None:
        self._unplugged = True

    def cut_power(self) -> None:
        self._no_power = True

    def press_button(self) -> None:
        self._button = True

    # The transport used by Ebb

    def write(self, data: bytes) -> None:
        text = (self.leftover + data).decode("ascii").strip()
        self.leftover = b""
        if self.on_command and not self._unplugged:
            self.on_command(text)
        if self._unplugged:
            raise OSError("unplugged")
        self.log.append(text)
        name, *args = text.split(",")
        handler = getattr(self, f"_do_{name.lower()}", None) if name else lambda: "OK"
        reply = handler(*(int(a) for a in args)) if handler else f"!8 Err: Unknown command '{name}'"
        self._replies.append((reply or "OK").encode("ascii") + b"\r\n")
        if name in {"QS", "QC", "QB", "ES"}:
            self._replies.append(b"OK\r\n")

    def readline(self) -> bytes:
        if self._unplugged:
            raise OSError("unplugged")
        return self._replies.pop(0) if self._replies else b""

    def close(self) -> None:
        pass

    # Commands

    def _queue(self, ms: int) -> None:
        """Wait until the one-place queue is free, as the real board does."""
        if not self.realtime:
            return
        now = time.monotonic()
        if self._busy_until > now:
            time.sleep(self._busy_until - now)
        self._busy_until = max(now, self._busy_until) + ms / 1000

    def _do_v(self) -> str:
        return "EBBv13_and_above EB Firmware Version " + ".".join(map(str, self.version))

    def _do_qs(self) -> str:
        return f"{self.steps[0]},{self.steps[1]}"

    def _do_qc(self) -> str:
        if self.garble:
            text, self.garble = self.garble, None
            return text
        return "0394,0010" if self._no_power else "0394,0300"

    def _do_qb(self) -> str:
        pressed, self._button = self._button, False
        return "1" if pressed else "0"

    def _do_es(self) -> str:
        self._busy_until = 0.0
        return "0"

    def _do_em(self, one: int, two: int) -> None:
        self.motors_on = bool(one and two)
        self.steps = (0, 0)

    def _do_sm(self, ms: int, a: int, b: int) -> str | None:
        for axis, steps in enumerate((a, b), 1):
            if abs(steps) * 1000 / ms > _MAX_RATE:
                return f"!0 Err: <axis{axis}> step rate too high"
        self._queue(ms)
        self.motors_on = True
        self.steps = (self.steps[0] + a, self.steps[1] + b)
        if self._no_power:  # the board keeps counting, but nothing moves
            return None
        before = from_steps(*self.where)
        self.where = (self.where[0] + a, self.where[1] + b)
        if self.pen_up:
            self.travels.append((self.servo, math.dist(before, from_steps(*self.where))))
        if not self.pen_up and (a or b):
            self.drawn[-1].append(from_steps(*self.where))
        return None

    def _do_sc(self, what: int, value: int) -> None:
        if what == 4:
            self.servo_up = value
        elif what == 5:
            self.servo_down = value

    def _do_sr(self, _ms: int, _on: int = 1) -> None:
        pass

    def _do_sp(self, value: int, ms: int = 1) -> str | None:
        if not 1 <= ms <= 65535:
            return "!6 Err: Invalid parameter value"
        if value >= 2 and self.version < (3, 0, 1):
            return "!6 Err: Invalid parameter value"
        self._queue(ms)
        if value == 3:
            self.servo_down = self.servo_up
        down = value == 0
        if down and self.pen_up:
            self.drawn.append([from_steps(*self.where)])
        self.pen_up = not down
        self.servo = self.servo_down if down else self.servo_up
        return None
