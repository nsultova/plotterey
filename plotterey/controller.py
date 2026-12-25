"""Everything the browser can ask of the plotter, made safe.

One thread talks to the plotter, so commands can never mix. Requests that make no sense right now
are refused at once; the others return a future.
"""

import itertools
import logging
import math
import secrets
import threading
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor

from plotterey.ebb import Ebb, EbbError, EbbLost
from plotterey.job import RESTING, Job, Pass, Plan, dry_run, plan
from plotterey.machine import (
    LIFT_TRAVEL,
    Machine,
    NotHomed,
    OutOfReach,
    Pen,
    PositionLost,
    PowerLost,
    clamp_path,
)
from plotterey.motion import Point

log = logging.getLogger("plotterey")


class Refused(Exception):
    """A request that cannot be done now. The text is meant for the person."""


class Controller:
    def __init__(self, open_board: Callable[[], Ebb | None], simulated: bool = False):
        self._open_board = open_board
        self._simulated = simulated
        self._thread = ThreadPoolExecutor(max_workers=1, thread_name_prefix="plotter")
        self._machine: Machine | None = None
        self._job: Job | None = None
        self._running: tuple[str, object] | None = None  # "plot" or "other", and which one
        self._lift_by_hand = False
        self._job_home: str | None = None  # the Home the job's placement belongs to
        self._stop = threading.Event()  # for everything but plots
        self._work: Future = Future()
        self._work.set_result(None)
        self._moves = 0
        self._plans: tuple[int, Plan] | None = None
        self._ids = itertools.count(1)
        self._job_id = 0
        self._home: str | None = None  # a new name each time Home is set
        self._park: Point = (0.0, 0.0)
        self._problem: str | None = None
        self._closed = False

    def state(self) -> dict:
        machine, job = self._machine, self._job
        return {
            "connected": machine is not None,
            "simulated": self._simulated,
            "homed": bool(machine and machine.homed),
            "home": self._home if machine and machine.homed else None,
            "position": [round(v, 2) for v in machine.position] if machine else None,
            "height": machine.height if machine else None,
            "busy": self._running is not None,
            "park": list(self._park),
            "problem": self._problem,
            "lift_by_hand": self._lift_by_hand,
            "job": self._job_state(job) if job else None,
        }

    def _job_state(self, job: Job) -> dict:
        angle, x, y = job.placement
        return {
            "id": self._job_id,
            **job.snapshot(),
            "placement": {"angle": angle, "x": x, "y": y},
            "needs_placement": self._job_home != self._home,
        }

    # Connection

    def tick(self) -> None:
        """Call about once a second: finds the plotter and notices when it goes away."""
        if self._closed or self._running:
            return
        self._thread.submit(self._look_after_connection).result()

    def _look_after_connection(self) -> None:
        try:
            if self._machine:
                self._guard(self._machine.check_power)
            else:
                self._connect()
            self._problem = None
        except (EbbError, PositionLost) as error:
            self._problem = str(error)

    def _connect(self) -> None:
        board = self._open_board()
        if not board:
            return
        try:
            machine = Machine(board)
            machine.release()
        except Exception:
            board.close()
            raise
        self._machine = machine

    def close(self) -> None:
        """Stop, lift the pen and let go of the plotter."""
        if self._closed:
            return
        self._closed = True
        self.pause()
        self._thread.submit(self._let_go).result()
        self._thread.shutdown()

    def _let_go(self) -> None:
        if self._machine:
            try:
                self._machine.release()
            except EbbError:
                pass
            self._drop()

    def _drop(self) -> None:
        if self._machine:
            self._machine.homed = False
            self._machine.close()
        self._machine = self._home = None

    def _guard(self, action: Callable):
        """Run something on the plotter. If it goes wrong, the pen comes up first."""
        machine = self._machine
        try:
            return action()
        except (NotHomed, OutOfReach):
            raise
        except Exception as problem:
            if machine:
                if machine.pen_down and isinstance(problem, (EbbLost, PowerLost)):
                    self._lift_by_hand = True
                if machine.pen_down or not isinstance(problem, PositionLost):
                    machine.emergency_lift()
            if not isinstance(problem, PositionLost):
                self._drop()  # replies may be out of step, so connect afresh
            raise

    # Moving by hand

    def release(self) -> Future:
        machine = self._free_machine()

        def let_go():
            self._home = None
            machine.release()

        return self._occupy(let_go)

    def home(self) -> Future:
        machine = self._free_machine()

        def set_home():
            machine.set_home()
            self._home = secrets.token_hex(8)
            self._lift_by_hand = False

        return self._occupy(set_home)

    def move(self, x: float, y: float, hover: bool = False) -> Future:
        """Bring the pen somewhere. A newer move replaces one still under way.

        With hover, small moves keep a height set by eye. Only for aligning.
        """
        machine = self._homed_machine()
        [point] = self._reachable([(x, y)], "This spot")
        self._stop.set()
        self._stop = stop = threading.Event()
        self._moves += 1
        number = self._moves

        def go():
            if number == self._moves:
                machine.clear_button()
                machine.go(point, stop, hover=hover)

        return self._thread.submit(self._guard, go)

    def height(self, mm: float) -> Future:
        machine = self._free_machine()
        return self._occupy(lambda: machine.set_height(mm))

    def test_pen(self, pen: dict) -> Future:
        """Touch the surface once, right where the pen is."""
        machine, pen = self._free_machine(), _pen(pen)

        def dip():
            machine.lift(pen)
            machine.lower(pen)
            machine.lift(pen)

        return self._occupy(dip)

    def unwatched(self) -> Future | None:
        """The last tab is gone. A pen set low by eye must not stay on the work."""
        machine = self._machine
        if machine and not self._running and machine.pen_down:
            return self.height(LIFT_TRAVEL)
        return None

    def park(self, x: float, y: float) -> None:
        [self._park] = self._reachable([(x, y)], "The resting spot")
        if self._job:
            self._job.set_park(self._park)

    # Plotting

    def plan(self, passes: list[dict]) -> dict:
        """Work out a plot. The result is what `plot` will draw, exactly."""
        if self._running:
            raise Refused("The plotter is moving")
        items = [
            Pass(_pen(p["pen"]), str(p["color"]), str(p["name"]), [_points(s) for s in p["strokes"]])
            for p in passes
        ]
        items = [p for p in items if any(p.strokes)]
        if not items:
            raise Refused("Nothing to plot")
        machine = self._machine
        start = machine.position if machine and machine.homed else self._park
        try:
            result = plan(items, start, self._park)
        except OutOfReach as error:
            raise Refused(str(error)) from error
        number = next(self._ids)
        self._plans = (number, result)
        return {"id": number, **result.as_dict()}

    def plot(self, number: int, placement: dict | None = None) -> Future:
        """Draw a plan. The placement says how the work lies on the table."""
        place = _placement(placement) if placement else (0.0, 0.0, 0.0)
        if self._job and self._job.state in RESTING | {"plotting"}:
            raise Refused("A plot is already running")
        machine = self._homed_machine()
        if not self._plans or self._plans[0] != number:
            raise Refused("The drawing changed. Try again")
        job = Job(machine, self._plans[1], self._park)
        job.placement = place
        self._job, self._job_id, self._job_home = job, number, self._home
        return self._work_on(self._job)

    def job_plan(self) -> dict:
        """What the latest plot draws, for a tab that did not start it."""
        if not self._job:
            raise Refused("There is no plot")
        return {"id": self._job_id, **self._job.plan.as_dict()}

    def dry_run(self, outlines: list) -> Future:
        machine = self._homed_machine()
        paths = [self._reachable(_points(o), "The outline") for o in outlines if o]
        self._stop = stop = threading.Event()

        def trace():
            machine.clear_button()
            dry_run(machine, paths, self._park, stop)

        return self._occupy(trace)

    def pause(self) -> None:
        self._stop.set()
        if self._job:
            self._job.pause()

    def resume(self, placement: dict | None = None, pens: list[dict] | None = None) -> Future:
        """Carry on. After a new Home, how the work lies must be said again."""
        job, machine = self._job, self._homed_machine(resuming=True)
        if not job or job.state not in RESTING:
            raise Refused("There is no paused plot")
        try:
            new_pens = [_pen(p) for p in pens] if pens else []
            if placement:
                job.place(_placement(placement))
                self._job_home = self._home
            elif self._job_home != self._home:
                raise Refused("Align the work again first")
            job.set_pens(new_pens)
            job.resume(machine)
        except (NotHomed, OutOfReach) as error:
            raise Refused(str(error)) from error
        return self._work_on(job)

    def abort(self) -> Future:
        self._stop.set()
        job = self._job
        if job and job.state in RESTING | {"plotting"}:
            if job.abort():
                return self._work_on(job)
        return self._work

    def _work_on(self, job: Job) -> Future:
        def work():
            job.work()
            self._lift_by_hand = self._lift_by_hand or job.snapshot()["lift_by_hand"]
            if job.disconnected:
                self._drop()

        self._work = self._occupy(work, "plot")
        return self._work

    # Rules

    def _occupy(self, action: Callable, kind: str = "other") -> Future:
        self._running = mine = (kind, object())

        def run():
            try:
                return self._guard(action)
            finally:
                if self._running is mine:  # something newer may be waiting already
                    self._running = None

        return self._thread.submit(run)

    def _free_machine(self, resuming: bool = False) -> Machine:
        # A plot that just came to rest may not have let go yet; continuing simply queues behind it.
        if self._running and not (resuming and self._running[0] == "plot"):
            raise Refused("The plotter is moving")
        if not self._machine:
            raise Refused("The plotter is not connected")
        return self._machine

    def _homed_machine(self, resuming: bool = False) -> Machine:
        machine = self._free_machine(resuming)
        if not machine.homed:
            raise Refused("Set Home first")
        return machine

    @staticmethod
    def _reachable(path: list[Point], name: str) -> list[Point]:
        try:
            return clamp_path(path, name)
        except OutOfReach as error:
            raise Refused(str(error)) from error


def _number(value) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("not a number")
    return number


def _placement(raw: dict) -> tuple[float, float, float]:
    return _number(raw["angle"]), _number(raw["x"]), _number(raw["y"])


def _points(raw) -> list[Point]:
    return [(_number(x), _number(y)) for x, y in raw]


def _pen(raw: dict) -> Pen:
    pen = Pen(_number(raw["tip"]), _number(raw["up"]), _number(raw["down"]))
    if not 0 <= pen.down < pen.up <= LIFT_TRAVEL:
        raise Refused("The pen must lift higher than it draws")
    return pen
