import math
import random
import threading

import pytest

from plotterey.ebb import Ebb
from plotterey.fake_ebb import FakeBoard
from plotterey.job import Job, Pass, dry_run, plan
from plotterey.machine import Machine, NotHomed, OutOfReach, Pen

PEN = Pen(tip=0.3, up=10, down=5)
PARK = (0.0, 0.0)
LINE = [(20.0, 20.0), (120.0, 20.0)]
FAR_LINE = [(20.0, 100.0), (120.0, 100.0)]


def make_pass(*strokes, name="Leaves", color="#7a1420"):
    return Pass(PEN, color, name, list(strokes))


def make_job(passes, **options):
    board = FakeBoard(**options)
    machine = Machine(Ebb(board))
    machine.set_home()
    return Job(machine, plan(passes, PARK, PARK), PARK), machine, board


def when_drawing(board, count, action):
    """Run an action at the nth movement slice with the pen down."""
    left = [count]

    def watch(text):
        if text.startswith("SM") and not board.pen_up:
            left[0] -= 1
            if left[0] == 0:
                action()

    board.on_command = watch


def when_moving(board, count, action):
    left = [count]

    def watch(text):
        if text.startswith("SM"):
            left[0] -= 1
            if left[0] == 0:
                action()

    board.on_command = watch


def joined(lines):
    result = []
    for line in lines:
        if result and math.dist(result[-1][-1], line[0]) < 0.02:
            result[-1] = result[-1] + line[1:]
        else:
            result.append(list(line))
    return [line for line in result if len(line) > 1]


def length(line):
    return sum(math.dist(a, b) for a, b in zip(line, line[1:]))


def off_path(p, path):
    best = math.inf
    for a, b in zip(path, path[1:]):
        dx, dy = b[0] - a[0], b[1] - a[1]
        size = dx * dx + dy * dy
        t = 0 if size == 0 else max(0, min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / size))
        best = min(best, math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy))
    return best


# Planning


def test_plan_alternates_travel_and_drawing_and_returns():
    result = plan([make_pass(LINE)], PARK, PARK)
    assert [e.up for e in result.events] == [True, False, True]
    assert result.events[0].pts == [PARK, LINE[0]]
    assert result.events[-1].pts == [LINE[1], PARK]
    assert result.events[0].t0 == 0
    assert all(a.t1 == b.t0 for a, b in zip(result.events, result.events[1:]))
    assert result.total == result.events[-1].t1
    # 100 mm at 60 mm/s takes at least 1.67 s
    drawing = result.events[1]
    assert 1.67 < drawing.t1 - drawing.t0 < 2.2


def test_plan_marks_where_each_pen_starts():
    result = plan([make_pass(LINE), make_pass(FAR_LINE, name="Stem")], PARK, PARK)
    assert result.marks[0] == 0
    assert result.marks[1] == next(e.t0 for e in result.events if e.pen == 1)


def test_plan_refuses_what_is_out_of_reach():
    with pytest.raises(OutOfReach, match="Stem"):
        plan([make_pass([(0, 0), (500, 0)], name="Stem")], PARK, PARK)


def test_plan_ignores_empty_strokes():
    assert len(plan([make_pass([], LINE)], PARK, PARK).events) == 3


# Plotting


def test_a_job_draws_its_lines_and_ends_at_the_resting_spot():
    job, machine, board = make_job([make_pass(FAR_LINE, LINE)])
    job.work()
    assert job.state == "done"
    assert [length(line) for line in joined(board.drawn)] == pytest.approx([100, 100], abs=0.05)
    assert board.pen_up
    assert machine.position == pytest.approx(PARK)


def test_a_dot_is_drawn():
    job, _, board = make_job([make_pass([(30.0, 30.0)])])
    job.work()
    assert job.state == "done"
    assert board.drawn == [[(30, 30)]]


def test_a_second_pen_waits_for_the_swap():
    job, machine, board = make_job([make_pass(LINE), make_pass(FAR_LINE, name="Stem", color="#112233")])
    job.set_park((200, 150))
    job.work()
    assert job.state == "swapping"
    assert board.pen_up
    assert machine.position == pytest.approx((200, 150))
    assert len(board.drawn) == 1
    assert (job.snapshot()["name"], job.snapshot()["color"]) == ("Stem", "#112233")
    job.resume()
    job.work()
    assert job.state == "done"
    assert len(board.drawn) == 2


def test_pausing_at_the_very_end_of_a_pass_still_asks_for_the_swap():
    job, _, board = make_job([make_pass(LINE), make_pass(FAR_LINE)])
    board.on_command = lambda text: job.pause() if text.startswith("SP,1") and board.drawn else None
    job.work()
    assert job.state == "swapping"


@pytest.mark.parametrize("seed", range(30))
def test_pausing_anywhere_draws_the_same_picture(seed):
    rng = random.Random(seed)
    strokes = []
    for _ in range(6):
        x, y = rng.uniform(125, 300), rng.uniform(125, 170)
        strokes.append([(x, y)])
        for _ in range(rng.randint(1, 8)):
            x, y = x + rng.uniform(-15, 15), y + rng.uniform(-15, 15)
            strokes[-1].append((x, y))
    plain, _, expected = make_job([make_pass(*strokes)])
    plain.work()

    job, machine, board = make_job([make_pass(*strokes)])
    pauses = 0
    for _ in range(5):
        when_moving(board, rng.randint(1, 60), job.pause)
        job.work()
        board.on_command = None
        if job.state != "paused":
            break
        pauses += 1
        assert board.pen_up
        if rng.random() < 0.5:
            machine.go((rng.uniform(0, 430), rng.uniform(0, 297)), threading.Event())
        job.resume()
    job.work()

    assert job.state == "done"
    assert pauses > 0
    want, got = joined(expected.drawn), joined(board.drawn)
    assert len(got) == len(want)
    for a, b in zip(want, got):
        original = min(strokes, key=lambda s: min(math.dist(s[0], a[0]), math.dist(s[-1], a[0])))
        for line in (a, b):
            assert max(off_path(p, original) for p in line) < 0.03
            assert max(off_path(p, line) for p in original) < 0.03
        # nothing is drawn twice
        assert length(b) == pytest.approx(length(original), abs=0.02 * len(original) * (pauses + 1))


def test_pausing_twice_is_one_pause():
    job, _, board = make_job([make_pass(LINE)])
    when_drawing(board, 10, lambda: (job.pause(), job.pause()))
    job.work()
    job.pause()
    assert job.state == "paused"
    board.on_command = None
    job.resume()
    job.work()
    assert job.state == "done"


def test_resuming_a_running_job_changes_nothing():
    job, _, _ = make_job([make_pass(LINE)])
    job.resume()
    assert job.state == "plotting"


def test_the_button_on_the_machine_pauses():
    job, _, board = make_job([make_pass(LINE)])
    when_drawing(board, 10, board.press_button)
    job.work()
    assert job.state == "paused"
    assert board.pen_up


def test_abort_lifts_and_goes_to_the_resting_spot():
    job, machine, board = make_job([make_pass(LINE)])
    when_drawing(board, 10, job.abort)
    job.work()
    assert job.state == "aborted"
    assert board.pen_up
    assert machine.position == pytest.approx(PARK)


def test_abort_while_paused():
    job, machine, board = make_job([make_pass(LINE)])
    when_drawing(board, 10, job.pause)
    job.work()
    job.abort()
    job.work()
    assert job.state == "aborted"
    assert machine.position == pytest.approx(PARK)


# Problems


def test_unplugging_while_drawing_asks_to_lift_by_hand():
    job, _, board = make_job([make_pass(LINE)])
    when_drawing(board, 10, board.unplug)
    job.work()
    assert job.state == "error"
    assert job.snapshot()["lift_by_hand"] is True
    assert job.snapshot()["error"]


def test_unplugging_while_travelling_does_not():
    job, _, board = make_job([make_pass(LINE)])
    when_moving(board, 2, board.unplug)
    job.work()
    assert job.state == "error"
    assert job.snapshot()["lift_by_hand"] is False


@pytest.mark.parametrize("moment", [2, 41, 66])
def test_after_a_power_cut_the_line_is_finished_without_a_gap(moment):
    job, machine, board = make_job([make_pass(LINE)])
    when_drawing(board, moment, board.cut_power)
    job.work()
    assert job.state == "error"
    with pytest.raises(NotHomed):
        job.resume()
    assert len(board.drawn) == 1
    drawn_until = board.drawn[0][-1][0]

    fresh_board = FakeBoard()
    fresh = Machine(Ebb(fresh_board))
    fresh.set_home()
    job.resume(fresh)
    job.work()
    assert job.state == "done"
    restart = fresh_board.drawn[0][0][0]
    assert drawn_until - 15 < restart <= drawn_until
    assert fresh_board.drawn[0][-1] == pytest.approx((120, 20))
    assert job.snapshot()["error"] is None


# Progress and dry run


def test_progress_follows_the_plan():
    job, _, board = make_job([make_pass(LINE)])
    when_drawing(board, 35, job.pause)
    job.work()
    drawing = job.plan.events[1]
    share = (job.snapshot()["t"] - drawing.t0) / (drawing.t1 - drawing.t0)
    assert share == pytest.approx(length(joined(board.drawn)[0]) / 100, abs=0.01)
    job.resume()
    job.work()
    assert job.snapshot()["t"] == job.plan.total


def test_dry_run_never_lowers_the_pen():
    machine = make_job([make_pass(LINE)])[1]
    board = machine._ebb._transport
    square = [(10.0, 10.0), (60.0, 10.0), (60.0, 60.0), (10.0, 10.0)]
    dry_run(machine, [square], PARK, threading.Event())
    assert board.drawn == []
    assert not [c for c in board.log if c.startswith("SP,0")]
    assert len([c for c in board.log if c.startswith("SM")]) > 40
    assert machine.position == pytest.approx(PARK)


def test_a_stopped_dry_run_stays_where_it_is():
    _, machine, board = make_job([make_pass(LINE)])
    stop = threading.Event()
    when_moving(board, 20, stop.set)
    dry_run(machine, [[(100.0, 100.0), (300.0, 100.0)]], PARK, stop)
    assert machine.position != pytest.approx(PARK, abs=1)


# Carrying on differently


def test_after_a_new_alignment_the_rest_follows_it():
    job, _, board = make_job([make_pass(LINE, FAR_LINE)])
    when_drawing(board, 30, job.pause)
    job.work()
    board.on_command = None
    stopped = board.drawn[0][-1]
    job.place((90, 200, 0))  # x, y becomes 200 - y, x
    job.resume()
    job.work()
    assert job.state == "done"
    assert board.drawn[1][0] == pytest.approx((180, stopped[0]), abs=0.03)
    assert board.drawn[1][-1] == pytest.approx((180, 120), abs=0.03)
    assert {round(x) for x, _ in board.drawn[2]} == {100}
    assert job.plan.events[1].pts[-1] == pytest.approx((180, 120))


def test_a_shift_out_of_reach_changes_nothing():
    job, _, board = make_job([make_pass(LINE)])
    when_drawing(board, 30, job.pause)
    job.work()
    with pytest.raises(OutOfReach):
        job.place((0, 400, 0))
    board.on_command = None
    job.resume()
    job.work()
    assert board.drawn[-1][-1] == pytest.approx((120, 20), abs=0.03)


def test_what_is_already_drawn_may_end_up_out_of_reach():
    job, _, _ = make_job([make_pass([(5.0, 5.0), (6.0, 5.0)]), make_pass(FAR_LINE)])
    job.work()
    job.place((0, 0, -50))
    job.resume()
    job.work()
    assert job.state == "done"


def test_pen_heights_changed_during_a_swap_are_used():
    job, _, board = make_job([make_pass(LINE), make_pass(FAR_LINE)])
    job.work()
    job.set_pens([PEN, Pen(tip=1, up=12, down=3)])
    job.resume()
    job.work()
    assert "SC,5,13027" in board.log


def test_a_new_place_is_measured_from_the_old_one():
    job, _, board = make_job([make_pass(LINE), make_pass(FAR_LINE)])
    job.placement = (0, 20, 20)
    job.work()
    for _ in range(2):  # saying the same place twice moves nothing twice
        job.place((90, 200, 50))
    job.resume()
    job.work()
    # FAR_LINE starts 0, 80 mm from the corner; turned by 90 degrees that is -80, 0
    assert board.drawn[1][0] in [pytest.approx((120, 50), abs=0.03), pytest.approx((120, 150), abs=0.03)]


def test_travel_after_a_swap_suits_the_new_pen():
    tall = Pen(tip=1, up=16, down=11)
    job, _, board = make_job([make_pass(LINE), Pass(tall, "#000000", "Stem", [FAR_LINE, LINE])])
    job.work()
    board.travels.clear()
    job.resume()
    job.work()
    assert min(servo for servo, mm in board.travels if mm > 0) >= 26774  # 16 mm


def test_abort_while_a_pause_is_finishing_is_not_lost():
    job, machine, board = make_job([make_pass(LINE)])
    when_drawing(board, 10, job.pause)
    verify = machine.verify

    def abort_now():
        verify()
        if job.state == "plotting":
            assert job.abort() is False  # the running work takes care of it

    machine.verify = abort_now
    job.work()
    assert job.state == "aborted"
    assert machine.position == pytest.approx(PARK)


def test_unplugging_while_lowering_asks_to_lift_by_hand():
    job, _, board = make_job([make_pass(LINE)])
    board.on_command = lambda text: board.unplug() if text.startswith("SP,0") else None
    job.work()
    assert job.snapshot()["lift_by_hand"] is True


def test_any_surprise_lifts_the_pen_and_ends_in_an_error(monkeypatch):
    job, machine, board = make_job([make_pass(LINE)])

    def surprise(*_):
        raise RuntimeError("surprise")

    monkeypatch.setattr(machine, "run", lambda line, stop: surprise() if machine.pen_down else 0)
    monkeypatch.setattr(machine, "go", lambda *a, **k: None)
    job.work()
    assert job.state == "error"
    assert board.pen_up
