"""The plotter as a machine: where the pen is, how far it may go, and stopping safely.

The plotter has no sensors. Its position is only known after Home was set by hand, and it is
forgotten whenever steps could have been lost.
"""

import math
import threading
import time
from dataclasses import dataclass

from plotterey.ebb import Ebb, EbbError
from plotterey.motion import Point, Slice, Trajectory, from_steps, to_steps

REACH = (430.0, 297.0)
TOLERANCE = 0.05 + 1e-9  # mm; rounding in the browser may put a point this far outside
OLDEST_FIRMWARE = (2, 6, 2)

DRAW = (60.0, 1016.0)  # mm/s, mm/s²
TRAVEL = (200.0, 1524.0)

LIFT_TRAVEL = 17.0  # mm
SERVO_LOW, SERVO_HIGH = 9855, 27831
SERVO_FAST = 2157  # units per 24 ms: the full travel in 200 ms
SERVO_SLOW = SERVO_FAST // 4

LOWEST_VOLTAGE = 250  # as reported by the board; about 300 when powered
MS_PER_CHECK = 150  # how often the button and the motor power are checked while moving


class NotHomed(Exception):
    """The position is unknown, so nothing may move."""


class OutOfReach(Exception):
    """A point lies where the pen cannot go."""


class PositionLost(Exception):
    """The position is no longer certain."""


class PowerLost(PositionLost):
    """The motors have no power."""


@dataclass(frozen=True)
class Pen:
    """Sizes in mm. Up and down are heights within the lift's 17 mm of travel."""

    tip: float
    up: float
    down: float


DEFAULT_PEN = Pen(tip=0.3, up=10, down=5)


def servo_value(mm: float) -> int:
    share = min(1.0, max(0.0, mm / LIFT_TRAVEL))
    return round(SERVO_LOW + share * (SERVO_HIGH - SERVO_LOW))


def _servo_wait(mm: float) -> int:
    """Milliseconds the lift needs for a change in height."""
    return 0 if mm == 0 else math.ceil(45 + 2.69 * 100 * abs(mm) / LIFT_TRAVEL)


def pen_seconds(pen: Pen) -> float:
    """How long lifting or lowering this pen takes."""
    return _servo_wait(pen.up - pen.down) / 1000


def clamp_path(path: list[Point], name: str) -> list[Point]:
    clamped = []
    for x, y in path:
        cx, cy = min(REACH[0], max(0, x)), min(REACH[1], max(0, y))
        if abs(cx - x) > TOLERANCE or abs(cy - y) > TOLERANCE:
            raise OutOfReach(f"{name} goes beyond the pen's reach")
        clamped.append((cx, cy))
    return clamped


class Machine:
    def __init__(self, ebb: Ebb):
        if ebb.version < OLDEST_FIRMWARE:
            raise EbbError("The plotter's firmware is older than 2.6.2 and needs an update")
        self._ebb = ebb
        self._steps = (0, 0)
        self._pen = DEFAULT_PEN
        self._height: float | None = None  # unknown until the first lift
        self._down = False
        self._since_check = 0  # ms of movement
        self.travelled = 0.0  # mm along the path of the latest run
        self.homed = False
        self._send(f"SC,10,{SERVO_FAST}")

    @property
    def position(self) -> Point:
        return from_steps(*self._steps)

    @property
    def pen_down(self) -> bool:
        return self._down

    @property
    def height(self) -> float | None:
        return self._height

    def close(self) -> None:
        self._ebb.close()

    # Home

    def release(self) -> None:
        """Let the arm move freely by hand."""
        self.homed = False
        self.lift(self._pen)
        self._ebb.command("EM,0,0")

    def set_home(self) -> None:
        """The arm is in the back-left corner now."""
        self.check_power()
        self._ebb.command("EM,1,1")
        self._steps = (0, 0)
        self.homed = True

    def verify(self) -> None:
        """Compare the board's own step count with ours, once it has finished moving."""
        expected = f"{self._steps[0]},{self._steps[1]}"
        deadline = time.monotonic() + 1
        while self._ask("QS") != expected:
            if time.monotonic() > deadline:
                self.homed = False
                raise PositionLost("The plotter lost count of its position")
            time.sleep(0.02)

    def check_power(self) -> None:
        if int(self._ask("QC").split(",")[1]) < LOWEST_VOLTAGE:
            self.homed = False
            raise PowerLost("The plotter has no motor power")

    # Pen

    def lift(self, pen: Pen) -> None:
        self._pen = pen
        self._move_pen(pen.up, down=False)

    def lower(self, pen: Pen) -> None:
        self._pen = pen
        self._move_pen(pen.down, down=True)

    def set_height(self, mm: float) -> None:
        """Move the pen slowly to a height, for adjusting it by eye."""
        self._send(f"SC,10,{SERVO_SLOW}")
        self._move_pen(min(LIFT_TRAVEL, max(0.0, mm)), down=False, slowness=4)
        self._send(f"SC,10,{SERVO_FAST}")

    def _move_pen(self, mm: float, down: bool, slowness: int = 1) -> None:
        change = LIFT_TRAVEL if self._height is None else mm - self._height
        self._send(f"SC,{5 if down else 4},{servo_value(mm)}")
        self._send(f"SP,{0 if down else 1},{_servo_wait(change) * slowness}")
        self._height, self._down = mm, down

    def emergency_lift(self) -> None:
        """Get the pen off the work and stop, whatever else went wrong."""
        self.homed = False
        self._height, self._down = None, False
        up = ["SP,3", "ES"] if self._ebb.version >= (3, 0, 1) else ["ES", "SP,1"]
        for text in up:
            try:
                self._ebb.query(text) if text == "ES" else self._ebb.command(text)
            except EbbError:
                pass  # nothing more can be done from here

    # Movement

    def go(self, point: Point, stop: threading.Event, keep_height: bool = False) -> None:
        """Travel with the pen lifted. Small nudges may keep a hover height."""
        self._require_home()
        [point] = clamp_path([point], "This point")
        if self._down or self._height is None or (self._height != self._pen.up and not keep_height):
            self.lift(self._pen)
        self.run(Trajectory([self.position, point], *TRAVEL), stop)

    def run(self, trajectory: Trajectory, stop: threading.Event) -> float:
        """Follow a path. When stopped, slow down along it. Returns the distance reached."""
        self._require_home()
        clamp_path(trajectory.points, "This path")
        start = trajectory.points[0]
        if any(abs(a - b) > TOLERANCE for a, b in zip(start, self.position)):
            raise ValueError(f"The path starts at {start}, but the pen is at {self.position}")
        if self.button_pressed():
            stop.set()
        t = self.travelled = 0.0
        for piece in trajectory.slices(self._steps):
            if stop.is_set():
                braking = trajectory.brake(t)
                for last in braking.slices(self._steps):
                    self._move(last)
                self.travelled = trajectory.distance(t) + braking.length
                return self.travelled
            self._move(piece)
            t += piece.ms / 1000
            self.travelled = trajectory.distance(t)
            if self._since_check >= MS_PER_CHECK:
                self._since_check = 0
                self.check_power()
                if self.button_pressed():
                    stop.set()
        self.travelled = trajectory.length
        return trajectory.length

    def button_pressed(self) -> bool:
        """Whether the button on the plotter was pressed since the last time we asked."""
        return self._ask("QB") == "1"

    def clear_button(self) -> None:
        self.button_pressed()

    def _move(self, piece: Slice) -> None:
        self._send(f"SM,{piece.ms},{piece.a},{piece.b}")
        self._steps = (self._steps[0] + piece.a, self._steps[1] + piece.b)
        self._since_check += piece.ms

    def _require_home(self) -> None:
        if not self.homed:
            raise NotHomed("Set Home first")

    def _send(self, text: str) -> None:
        try:
            self._ebb.command(text)
        except EbbError:
            self.homed = False
            raise

    def _ask(self, text: str) -> str:
        try:
            return self._ebb.query(text)
        except EbbError:
            self.homed = False
            raise
