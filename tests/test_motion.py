import math
import random

import pytest

from plotterey.motion import (
    MAX_STEP_RATE,
    Trajectory,
    from_steps,
    order_strokes,
    to_steps,
)


def random_path(rng):
    points = [(rng.uniform(0, 430), rng.uniform(0, 297))]
    for _ in range(rng.randint(1, 40)):
        reach = rng.choice([0.05, 1, 30, 200])
        x, y = points[-1]
        points.append(
            (min(430, max(0, x + rng.uniform(-reach, reach))), min(297, max(0, y + rng.uniform(-reach, reach))))
        )
    return points


PATHS = [random_path(random.Random(seed)) for seed in range(200)]


def distance_to_path(p, path):
    best = math.inf
    for a, b in zip(path, path[1:]):
        dx, dy = b[0] - a[0], b[1] - a[1]
        size = dx * dx + dy * dy
        t = 0 if size == 0 else max(0, min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / size))
        best = min(best, math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy))
    return best


def test_steps_round_trip():
    assert to_steps((10, 0)) == (800, 800)
    assert to_steps((0, 10)) == (800, -800)
    assert from_steps(*to_steps((12.5, 100))) == pytest.approx((12.5, 100))


def test_slices_end_exactly():
    for path in PATHS:
        start = to_steps(path[0])
        slices = list(Trajectory(path, 60, 1016).slices(start))
        total = (start[0] + sum(s.a for s in slices), start[1] + sum(s.b for s in slices))
        assert total == to_steps(path[-1])


def test_no_motor_is_asked_to_go_too_fast():
    for path in PATHS:
        for s in Trajectory(path, 1000, 1524).slices(to_steps(path[0])):
            assert max(abs(s.a), abs(s.b)) / (s.ms / 1000) <= MAX_STEP_RATE


def test_speed_and_acceleration_stay_within_limits():
    for path in PATHS[:60]:
        move = Trajectory(path, 60, 1016)
        dt = 0.0005
        before = 0.0
        for i in range(1, int(move.duration / dt)):
            now = move.speed_at(i * dt)
            assert now <= 60 * 1.01
            assert abs(now - before) <= 1016 * dt * 1.01
            before = now


def speed_at_distance(move, distance):
    low, high = 0.0, move.duration
    for _ in range(60):
        middle = (low + high) / 2
        low, high = (middle, high) if move.distance(middle) < distance else (low, middle)
    return move.speed_at(low)


def test_corners_slow_down_and_straight_lines_do_not():
    corner = Trajectory([(0, 0), (100, 0), (100, 100)], 60, 1016)
    assert speed_at_distance(corner, 100) < 20
    straight = Trajectory([(i, 0) for i in range(101)], 60, 1016)
    assert speed_at_distance(straight, 50) == pytest.approx(60)


def test_brake_stops_on_the_path():
    rng = random.Random(1)
    for path in PATHS[:20]:
        move = Trajectory(path, 200, 1524)
        for _ in range(20):
            t = rng.uniform(0, move.duration)
            stop = move.brake(t)
            assert stop.at(0) == pytest.approx(move.at(t), abs=1e-6)
            assert stop.speed_at(0) == pytest.approx(move.speed_at(t), abs=1e-6)
            assert stop.speed_at(stop.duration) == pytest.approx(0, abs=1e-3)
            for i in range(11):
                assert distance_to_path(stop.at(stop.duration * i / 10), path) < 0.01


def test_rest_continues_from_a_distance():
    move = Trajectory([(0, 0), (10, 0), (10, 10)], 60, 1016)
    assert move.rest(4) == [(4, 0), (10, 0), (10, 10)]
    assert move.rest(15) == [(10, 5), (10, 10)]


@pytest.mark.parametrize("path", [[(5, 5)], [(5, 5), (5, 5), (5, 5)]])
def test_dots_need_no_movement(path):
    move = Trajectory(path, 60, 1016)
    assert move.duration == 0
    assert move.at(0) == (5, 5)
    assert list(move.slices(to_steps((5, 5)))) == []
    assert move.brake(0).duration == 0


def test_order_takes_the_nearest_end_first():
    far = [(100.0, 0.0), (110.0, 0.0)]
    backwards = [(30.0, 0.0), (10.0, 0.0)]
    assert order_strokes([far, backwards], (0, 0)) == [backwards[::-1], far]


def test_order_keeps_very_large_files_in_file_order():
    strokes = [[(float(7100 - i), 0.0), (float(7100 - i), 1.0)] for i in range(7001)]
    ordered = order_strokes(strokes, (0, 0))
    assert [s[0][0] for s in ordered] == [s[0][0] for s in strokes]


def circle(radius, step=0.1):
    n = max(12, int(2 * math.pi * radius / step))
    return [
        (50 + radius * math.cos(2 * math.pi * i / n), 50 + radius * math.sin(2 * math.pi * i / n))
        for i in range(n + 1)
    ]


def travelled_line(path, speed=60, accel=1016):
    a, b = to_steps(path[0])
    line = [from_steps(a, b)]
    for s in Trajectory(path, speed, accel).slices((a, b)):
        a, b = a + s.a, b + s.b
        line.append(from_steps(a, b))
    return line


@pytest.mark.parametrize("radius", [0.3, 1, 3, 20])
def test_small_curves_stay_round(radius):
    path = circle(radius)
    line = travelled_line(path)
    assert max(distance_to_path(p, line) for p in path) < 0.03


def test_corners_stay_sharp():
    path = [(0, 0), (10, 0), (10, 10), (3, 1), (20, 1)]
    line = travelled_line(path)
    assert max(distance_to_path(p, line) for p in path) < 0.03


def test_tight_curves_are_drawn_slower():
    # 60 mm/s around a 1 mm radius would need 3.5 times the allowed acceleration
    move = Trajectory(circle(1), 60, 1016)
    assert max(move.speed_at(move.duration * i / 200) for i in range(200)) < 1.1 * math.sqrt(1016)
    wide = Trajectory(circle(20), 60, 1016)
    assert max(wide.speed_at(wide.duration * i / 200) for i in range(200)) == pytest.approx(60)


def test_slices_are_long_enough_for_the_usb_connection():
    for path in PATHS[:50] + [circle(0.3)]:
        slices = list(Trajectory(path, 60, 1016).slices(to_steps(path[0])))
        assert all(s.ms >= 5 for s in slices[:-1])
