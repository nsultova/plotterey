"""Plots: pen passes, pausing, swapping pens, aborting, and carrying on after a problem."""

import logging
import math
import threading
from dataclasses import dataclass, field, replace

from plotterey.ebb import EbbError, EbbLost
from plotterey.machine import (
    DRAW,
    TRAVEL,
    Machine,
    NotHomed,
    Pen,
    PositionLost,
    PowerLost,
    clamp_path,
    lift_seconds,
    lower_seconds,
)
from plotterey.motion import Point, Trajectory, order_strokes

log = logging.getLogger("plotterey")

DRY_RUN = (100.0, 1016.0)
# mm. After an error the last movements may not have happened: up to 50 ms are still queued,
# and a power cut is noticed up to 150 ms late.
RESTART_EARLIER = 3.0
RESTART_EARLIER_AFTER_POWER_CUT = 12.0
Placement = tuple[float, float, float]  # degrees and mm: how the work lies on the table
RESTING = {"paused", "swapping", "error"}


@dataclass
class Pass:
    """Everything one pen draws."""

    pen: Pen
    color: str
    name: str
    strokes: list[list[Point]]


@dataclass
class Event:
    """One movement of the plan. `pen` is the index of the pass."""

    pen: int
    up: bool
    pts: list[Point]
    t0: float
    t1: float
    length: float


@dataclass
class Plan:
    passes: list[Pass]
    events: list[Event] = field(default_factory=list)
    marks: list[float] = field(default_factory=list)
    drawing: list[list[Event]] = field(default_factory=list)  # per pass, one event per stroke

    @property
    def total(self) -> float:
        return self.events[-1].t1 if self.events else 0.0

    def as_dict(self) -> dict:
        return {
            "total": self.total,
            "marks": self.marks,
            "passes": [{"name": p.name, "color": p.color, "tip": p.pen.tip} for p in self.passes],
            "events": [
                {
                    "pen": e.pen,
                    "up": e.up,
                    "pts": [[round(x, 3), round(y, 3)] for x, y in e.pts],
                    "t0": round(e.t0, 3),
                    "t1": round(e.t1, 3),
                }
                for e in self.events
            ],
        }


def plan(passes: list[Pass], start: Point, park: Point) -> Plan:
    """Decide the order of all lines and when each is drawn. Preview and plot both use this."""
    result = Plan([])
    here, now = start, 0.0

    def add(index: int, up: bool, pts: list[Point], extra: float) -> Event:
        nonlocal here, now
        line = Trajectory(pts, *(TRAVEL if up else DRAW))
        event = Event(index, up, pts, now, now + line.duration + extra, line.length)
        result.events.append(event)
        here, now = pts[-1], event.t1
        return event

    for index, item in enumerate(passes):
        strokes = [clamp_path([tuple(p) for p in s], item.name) for s in item.strokes if s]
        if index:
            add(index - 1, True, [here, park], 0)
        strokes = order_strokes(strokes, here)
        result.passes.append(Pass(item.pen, item.color, item.name, strokes))
        result.marks.append(now)
        result.drawing.append([])
        for stroke in strokes:
            add(index, True, [here, stroke[0]], lift_seconds(item.pen))
            result.drawing[-1].append(add(index, False, stroke, lower_seconds(item.pen)))
    if passes:
        add(len(passes) - 1, True, [here, park], 0)
    return result


class Job:
    """One plot. `work` runs until the job rests or ends; everything else returns at once.

    While the job rests (paused, swapping, error) the machine is free for other movements.
    """

    def __init__(self, machine: Machine, plan: Plan, park: Point):
        self.machine = machine
        self.plan = plan
        self.state = "plotting"
        self.placement: Placement = (0.0, 0.0, 0.0)  # where the work lay when it was planned
        self._lock = threading.Lock()  # guards state against an abort arriving at the same moment
        self._park = park
        self._stop = threading.Event()
        self._aborting = False
        self._pass = 0
        self._stroke = 0
        self._rest: list[Point] | None = None  # what is left of an interrupted line
        self._rest_length = 0.0
        self._current: Trajectory | None = None  # the line being drawn right now
        self._error: str | None = None
        self._lift_by_hand = False
        self.disconnected = False  # whether the connection was lost while working

    # From any thread

    def pause(self) -> None:
        if self.state == "plotting":
            self._stop.set()

    def abort(self) -> bool:
        """Ends the job. Returns whether it was resting: then call `work` to bring the pen home."""
        with self._lock:
            if self.state in RESTING | {"plotting"}:
                self._aborting = True
                self._stop.set()
            return self.state in RESTING

    def set_park(self, point: Point) -> None:
        [self._park] = clamp_path([point], "The resting spot")

    def resume(self, machine: Machine | None = None) -> None:
        """Get ready to carry on. A new connection brings a new machine."""
        if self.state not in RESTING:
            return
        if not (machine or self.machine).homed:
            raise NotHomed("Set Home first")
        self.machine = machine or self.machine
        self._error, self._lift_by_hand, self.disconnected = None, False, False
        self._stop.clear()
        self.state = "plotting"

    def place(self, placement: Placement) -> None:
        """The work lies somewhere else now. The rest of the job follows it."""
        turn = placement[0] - self.placement[0]
        c, s = math.cos(math.radians(turn)), math.sin(math.radians(turn))
        x, y = self.placement[1:]
        self._shift(turn, placement[1] - (x * c - y * s), placement[2] - (x * s + y * c))
        self.placement = placement

    def _shift(self, angle: float, dx: float, dy: float) -> None:
        """Turn everything by an angle in degrees, then move it."""
        c, s = math.cos(math.radians(angle)), math.sin(math.radians(angle))

        def moved(path: list[Point]) -> list[Point]:
            return [(x * c - y * s + dx, x * s + y * c + dy) for x, y in path]

        passes = [replace(p, strokes=[moved(q) for q in p.strokes]) for p in self.plan.passes]
        rest = moved(self._rest) if self._rest else None
        # Only what is still to be drawn has to be within reach.
        for number in range(self._pass, len(passes)):
            item = passes[number]
            first = self._stroke if number == self._pass else 0
            for index in range(first, len(item.strokes)):
                if rest and (number, index) == (self._pass, self._stroke):
                    rest = clamp_path(rest, item.name)
                else:
                    item.strokes[index] = clamp_path(item.strokes[index], item.name)
        events = {id(e): replace(e, pts=moved(e.pts)) for e in self.plan.events}
        drawing = [[events[id(e)] for e in per_pass] for per_pass in self.plan.drawing]
        self.plan = Plan(passes, list(events.values()), self.plan.marks, drawing)
        self._rest = rest

    def set_pens(self, pens: list[Pen]) -> None:
        for item, pen in zip(self.plan.passes, pens):
            item.pen = pen

    def snapshot(self) -> dict:
        item = self.plan.passes[self._pass] if self._pass < len(self.plan.passes) else None
        return {
            "state": self.state,
            "pass": self._pass,
            "passes": len(self.plan.passes),
            "name": item.name if item else None,
            "color": item.color if item else None,
            "t": self._time(),
            "total": self.plan.total,
            "error": self._error,
            "lift_by_hand": self._lift_by_hand,
        }

    def _time(self) -> float:
        if self._pass >= len(self.plan.passes):
            return self.plan.total
        strokes = self.plan.drawing[self._pass]
        if self._stroke >= len(strokes):
            return strokes[-1].t1 if strokes else self.plan.marks[self._pass]
        event = strokes[self._stroke]
        current, rest = self._current, self._rest
        if current is not None:
            left = current.length - self.machine.travelled
        elif rest is not None:
            left = self._rest_length
        else:
            return event.t0
        return event.t1 - (event.t1 - event.t0) * (left / event.length if event.length else 1)

    # On the machine's thread

    def work(self) -> None:
        try:
            if not self._aborting:
                self.machine.clear_button()
            self._work()
        except Exception as problem:  # whatever it is, the pen must come up
            self._fail(problem)

    def _end_as(self, state: str) -> bool:
        """Settle on a state, unless an abort came in just now."""
        with self._lock:
            if self._aborting:
                return False
            self.state = state
            return True

    def _work(self) -> None:
        while self._pass < len(self.plan.passes) and not self._aborting:
            item = self.plan.passes[self._pass]
            if self._stroke < len(item.strokes):
                self._draw(item.pen, item.strokes[self._stroke])
                if self._stroke < len(item.strokes) and self._stop.is_set():
                    break
                continue
            self._stop.clear()  # a pause at the very end is the pen swap itself
            self._pass, self._stroke = self._pass + 1, 0
            self.machine.go(self._park, self._stop, item.pen)
            self.machine.verify()
            if self._pass < len(self.plan.passes) and self._end_as("swapping"):
                return
        if not self._aborting:
            if self._pass == len(self.plan.passes):
                self.state = "done"
                return
            self.machine.verify()
            if self._end_as("paused"):
                return
        self._stop.clear()
        if self.machine.homed:
            self.machine.go(self._park, self._stop)
        self.state = "aborted"

    def _draw(self, pen: Pen, stroke: list[Point]) -> None:
        """Draw one line, or what is left of it. A pause leaves the remainder in `_rest`."""
        path = self._rest or stroke
        self.machine.go(path[0], self._stop, pen)
        if self._stop.is_set():
            return
        self.machine.lower(pen)
        line = Trajectory(path, *DRAW)
        self.machine.travelled = 0.0
        self._current = line
        reached = self.machine.run(line, self._stop)
        self.machine.check_power()  # only then is the line certainly on the paper
        self._rest_length = line.length - reached
        self._rest = line.rest(reached) if reached < line.length else None
        self._current = None
        if self._rest is None:
            self._stroke += 1
        self.machine.lift(pen)

    def _fail(self, problem: Exception) -> None:
        was_down = self.machine.pen_down
        if self._current is not None:
            power_cut = isinstance(problem, PowerLost)
            back = RESTART_EARLIER_AFTER_POWER_CUT if power_cut else RESTART_EARLIER
            reached = max(0.0, self.machine.travelled - back)
            self._rest_length = self._current.length - reached
            self._rest = self._current.rest(reached)
            self._current = None
        self.machine.emergency_lift()
        known = isinstance(problem, (EbbError, PositionLost, NotHomed))
        self._error = str(problem) if known else "Something went wrong"
        if not known:
            log.error("the plot stopped", exc_info=problem)
        # After any board error replies may be out of step, so the connection starts afresh.
        self.disconnected = not isinstance(problem, (PositionLost, NotHomed))
        self._lift_by_hand = was_down and isinstance(problem, (EbbLost, PowerLost))
        self.state = "aborted" if self._aborting else "error"


def dry_run(machine: Machine, outlines: list[list[Point]], park: Point, stop: threading.Event) -> None:
    """Trace outlines with the pen lifted, then go to the resting spot unless stopped."""
    for outline in outlines:
        path = clamp_path([tuple(p) for p in outline], "The outline")
        machine.go(path[0], stop)
        if stop.is_set():
            return
        machine.run(Trajectory(path, *DRY_RUN), stop)
        if stop.is_set():
            return
    machine.go(park, stop)
