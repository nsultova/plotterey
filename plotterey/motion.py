"""Turn drawn lines into timed motor steps. Pure functions, no hardware."""

import math
from bisect import bisect_right
from collections.abc import Iterator
from dataclasses import dataclass

import numpy as np

Point = tuple[float, float]

STEPS_PER_MM = 80
MAX_STEP_RATE = 24995
SLICE_MS = (25, 18, 12, 8, 5)  # the longest that stays true to the path is used
TRUE_TO_PATH = 0.015  # mm
CORNER_DEVIATION = 0.02  # mm; how far a rounded corner could stray, sets the corner speed
KEEP_ORDER_ABOVE = 7000

# Planned a little below the board's limit: rounding to whole steps can add one step per slice.
_PLANNED_STEP_RATE = MAX_STEP_RATE - 2 * 1000 / SLICE_MS[-1]


def to_steps(p: Point) -> tuple[int, int]:
    return round((p[0] + p[1]) * STEPS_PER_MM), round((p[0] - p[1]) * STEPS_PER_MM)


def from_steps(a: int, b: int) -> Point:
    return (a + b) / (2 * STEPS_PER_MM), (a - b) / (2 * STEPS_PER_MM)


@dataclass(frozen=True)
class Slice:
    """Move both motors by a number of steps in a number of milliseconds."""

    ms: int
    a: int
    b: int


@dataclass(frozen=True)
class _Phase:
    """A stretch of constant acceleration: start time, start distance, start speed, acceleration."""

    t: float
    s: float
    v: float
    a: float


class Trajectory:
    """A path travelled from standstill to standstill, slowing down for corners."""

    def __init__(self, path: list[Point], speed: float, accel: float):
        self.points = [path[0]] + [b for a, b in zip(path, path[1:]) if a != b]
        self._accel = accel
        self._distances = [0.0]
        for a, b in zip(self.points, self.points[1:]):
            self._distances.append(self._distances[-1] + math.dist(a, b))
        self.length = self._distances[-1]
        self._phases: list[_Phase] = []
        self.duration = 0.0
        self._plan(speed)

    def _plan(self, speed: float) -> None:
        points, n = self.points, len(self.points) - 1
        lengths = [b - a for a, b in zip(self._distances, self._distances[1:])]
        units = [
            ((b[0] - a[0]) / size, (b[1] - a[1]) / size) for a, b, size in zip(points, points[1:], lengths)
        ]
        limits = [
            min(speed, _PLANNED_STEP_RATE / STEPS_PER_MM / max(abs(x + y), abs(x - y))) for x, y in units
        ]
        nodes = [0.0] * (n + 1)
        for i in range(1, n):
            nodes[i] = min(limits[i - 1], limits[i], self._corner_speed(units[i - 1], units[i], min(lengths[i - 1 : i + 1])))
        for i in range(n):
            nodes[i + 1] = min(nodes[i + 1], math.sqrt(nodes[i] ** 2 + 2 * self._accel * lengths[i]))
        for i in reversed(range(n)):
            nodes[i] = min(nodes[i], math.sqrt(nodes[i + 1] ** 2 + 2 * self._accel * lengths[i]))
        for i in range(n):
            self._segment(self._distances[i], lengths[i], nodes[i], nodes[i + 1], limits[i])

    def _corner_speed(self, u: Point, v: Point, shortest: float) -> float:
        half = math.sqrt(max(0.0, (1 - (u[0] * v[0] + u[1] * v[1])) / 2))  # sine of half the turn
        opening = math.sqrt(max(0.0, 1 - half * half))
        if opening > 1 - 1e-9:
            return math.inf
        corner = CORNER_DEVIATION * opening / (1 - opening)
        # Many short segments are a curve: its radius limits the speed, not the single corner.
        curve = shortest * opening / (2 * half)
        return math.sqrt(self._accel * max(CORNER_DEVIATION / 4, min(corner, curve)))

    def _segment(self, start: float, length: float, v0: float, v1: float, limit: float) -> None:
        a = self._accel
        peak = min(limit, math.sqrt((v0 * v0 + v1 * v1) / 2 + a * length))
        peak = max(peak, v0, v1)
        speeding, slowing = (peak * peak - v0 * v0) / (2 * a), (peak * peak - v1 * v1) / (2 * a)
        cruising = length - speeding - slowing
        self._add(start, v0, a, (peak - v0) / a)
        if cruising > 1e-12:
            self._add(start + speeding, peak, 0.0, cruising / peak)
        self._add(start + length - slowing, peak, -a, (peak - v1) / a)

    def _add(self, s: float, v: float, a: float, time: float) -> None:
        if time > 0:
            self._phases.append(_Phase(self.duration, s, v, a))
            self.duration += time

    def _phase(self, t: float) -> tuple[_Phase, float]:
        t = min(max(t, 0.0), self.duration)
        phase = self._phases[max(0, bisect_right(self._phases, t, key=lambda p: p.t) - 1)]
        return phase, t - phase.t

    def distance(self, t: float) -> float:
        if not self._phases:
            return 0.0
        if t >= self.duration:
            return self.length
        p, dt = self._phase(t)
        return min(self.length, p.s + p.v * dt + p.a * dt * dt / 2)

    def speed_at(self, t: float) -> float:
        if not self._phases:
            return 0.0
        p, dt = self._phase(t)
        return max(0.0, p.v + p.a * dt)

    def _point(self, distance: float) -> Point:
        if distance >= self.length:
            return self.points[-1]
        i = bisect_right(self._distances, distance) - 1
        a, b = self.points[i], self.points[i + 1]
        f = (distance - self._distances[i]) / (self._distances[i + 1] - self._distances[i])
        return a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f

    def at(self, t: float) -> Point:
        return self._point(self.distance(t))

    def rest(self, distance: float) -> list[Point]:
        """The part of the path that is still ahead after a distance."""
        if distance >= self.length:
            return [self.points[-1]]
        return [self._point(distance)] + self.points[bisect_right(self._distances, distance) :]

    def brake(self, t: float) -> "Trajectory":
        """Slow down to a stop along the path, starting with the speed reached at a time."""
        v = self.speed_at(t)
        stop = Trajectory(self.rest(self.distance(t)), 1.0, self._accel)
        way = min(stop.length, v * v / (2 * self._accel))
        end = stop._point(way)
        stop.points = stop.points[: bisect_right(stop._distances, way)]
        stop._distances = stop._distances[: len(stop.points)]
        if way > stop._distances[-1]:
            stop.points.append(end)
            stop._distances.append(way)
        stop.length, stop.duration, stop._phases = way, 0.0, []
        if way > 0:
            stop._add(0.0, v, -v * v / (2 * way), 2 * way / v)
        return stop

    def slices(self, start: tuple[int, int], t0: float = 0) -> Iterator[Slice]:
        """Timed steps from t0 on. Each aims at an absolute position, so rounding never adds up."""
        done, t = start, t0
        while t < self.duration:
            left = math.ceil((self.duration - t) * 1000 - 1e-6)
            ms = next((m for m in SLICE_MS if m <= left and self._is_straight(t, t + m / 1000)), None)
            if ms is None:
                ms = max(1, min(left, SLICE_MS[-1]))
            t = self.duration if ms >= left else t + ms / 1000
            target = to_steps(self.at(t))
            yield Slice(ms, target[0] - done[0], target[1] - done[1])
            done = target

    def _is_straight(self, t0: float, t1: float) -> bool:
        """Whether a straight line between two moments stays true to the path."""
        d0, d1 = self.distance(t0), self.distance(t1)
        between = self.points[bisect_right(self._distances, d0) : bisect_right(self._distances, d1)]
        if not between:
            return True
        (ax, ay), (bx, by) = self._point(d0), self._point(d1)
        dx, dy = bx - ax, by - ay
        size = dx * dx + dy * dy
        for x, y in between:
            f = 0 if size == 0 else min(1, max(0, ((x - ax) * dx + (y - ay) * dy) / size))
            if math.hypot(x - ax - f * dx, y - ay - f * dy) > TRUE_TO_PATH:
                return False
        return True


def order_strokes(strokes: list[list[Point]], start: Point) -> list[list[Point]]:
    """Always go to the nearest end of the nearest line next. Very large files keep their order."""
    if not strokes:
        return []
    if len(strokes) > KEEP_ORDER_ABOVE:
        ordered = []
        for stroke in strokes:
            if math.dist(start, stroke[-1]) < math.dist(start, stroke[0]):
                stroke = stroke[::-1]
            ordered.append(stroke)
            start = stroke[-1]
        return ordered
    ends = np.array([[s[0], s[-1]] for s in strokes])
    ordered = []
    for _ in strokes:
        gaps = ((ends - start) ** 2).sum(axis=2)
        i, end = np.unravel_index(gaps.argmin(), gaps.shape)
        stroke = strokes[i][::-1] if end else strokes[i]
        ends[i] = np.inf
        ordered.append(stroke)
        start = stroke[-1]
    return ordered
