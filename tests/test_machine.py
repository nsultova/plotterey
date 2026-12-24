import threading
import time

import pytest

from plotterey.ebb import Ebb, EbbError, EbbLost
from plotterey.fake_ebb import FakeBoard
from plotterey.machine import (
    Machine,
    NotHomed,
    OutOfReach,
    Pen,
    PositionLost,
    PowerLost,
    clamp_path,
    servo_value,
)
from plotterey.motion import Trajectory, from_steps

PEN = Pen(tip=0.3, up=10, down=5)


def machine(home=True, **options):
    board = FakeBoard(**options)
    m = Machine(Ebb(board))
    if home:
        m.set_home()
    return m, board


def never():
    return threading.Event()


def after(board, count, action):
    """Run an action when the board receives its nth movement slice from now."""
    left = [count]

    def watch(text):
        if text.startswith("SM"):
            left[0] -= 1
            if left[0] == 0:
                action()

    board.on_command = watch


def test_servo_values_cover_the_published_range_and_never_leave_it():
    assert [servo_value(mm) for mm in (0, 17, -1, 18)] == [9855, 27831, 9855, 27831]
    assert servo_value(8.5) == 18843


def test_old_firmware_is_refused():
    with pytest.raises(EbbError, match="2.6.2"):
        machine(version=(2, 5, 0))


def test_connecting_moves_nothing():
    _, board = machine(home=False)
    assert not [c for c in board.log if c.startswith(("SM", "SP", "EM", "HM"))]


def test_nothing_moves_before_home_is_set():
    m, board = machine(home=False)
    with pytest.raises(NotHomed):
        m.go((10, 10), never())
    with pytest.raises(NotHomed):
        m.run(Trajectory([(0, 0), (10, 0)], 60, 1016), never())
    assert board.where == (0, 0)


def test_go_moves_to_the_point():
    m, board = machine()
    m.go((120, 80), never())
    assert m.position == pytest.approx((120, 80))
    assert from_steps(*board.where) == pytest.approx((120, 80))


def test_targets_outside_the_reach_are_refused():
    m, board = machine()
    for point in [(431, 0), (0, 298), (-1, 0), (0, -1)]:
        with pytest.raises(OutOfReach):
            m.go(point, never())
    with pytest.raises(OutOfReach):
        m.run(Trajectory([(0, 0), (500, 0)], 60, 1016), never())
    assert board.where == (0, 0)


def test_tiny_overshoot_is_pulled_back_to_the_edge():
    assert clamp_path([(430.04, -0.04), (10, 297.05)], "Leaves") == [(430, 0), (10, 297)]
    with pytest.raises(OutOfReach, match="Leaves"):
        clamp_path([(430.06, 0)], "Leaves")


def test_a_path_must_start_where_the_pen_is():
    m, _ = machine()
    with pytest.raises(ValueError):
        m.run(Trajectory([(50, 0), (60, 0)], 60, 1016), never())


def test_motors_are_only_switched_for_release_and_home():
    m, board = machine(home=False)
    m.release()
    m.set_home()
    m.go((50, 50), never())
    m.lower(PEN)
    m.run(Trajectory([(50, 50), (80, 50)], 60, 1016), never())
    m.lift(PEN)
    m.verify()
    assert [c for c in board.log if c.startswith("EM")] == ["EM,0,0", "EM,1,1"]


def test_releasing_forgets_home_and_lifts():
    m, board = machine()
    m.lower(PEN)
    m.release()
    assert not m.homed
    assert board.pen_up
    assert not board.motors_on


def test_pen_heights_reach_the_servo():
    m, board = machine()
    m.lower(PEN)
    assert (board.pen_up, board.servo) == (False, servo_value(5))
    m.lift(PEN)
    assert (board.pen_up, board.servo) == (True, servo_value(10))


def test_pen_waits_long_enough():
    m, board = machine()
    m.lower(PEN)
    m.lift(PEN)
    # 5 of 17 mm is 29.4 %, times 2.69 ms, plus 45 ms
    assert board.log[-1] == "SP,1,125"
    m.lower(PEN)
    # lowering runs at half speed: 2 ms more per %
    assert board.log[-1] == "SP,0,183"


def lowest_travel(board):
    return min(servo for servo, mm in board.travels if mm > 0)


def test_travel_is_as_high_as_the_pen_needs():
    m, board = machine()
    tall = Pen(tip=1, up=16, down=11)
    m.lower(PEN)
    m.lift(PEN)
    m.go((50, 0), never(), pen=tall)
    assert lowest_travel(board) == servo_value(16)


def test_without_a_known_pen_travel_is_at_the_very_top():
    m, board = machine()
    m.set_height(9)
    m.go((50, 0), never())
    assert lowest_travel(board) == servo_value(17)


def test_lifting_never_lowers():
    m, board = machine()
    m.set_height(16)
    m.lift(PEN)
    assert board.servo == servo_value(16)
    m.release()
    assert board.servo == servo_value(17)


def test_a_long_rest_lifts_again_before_travelling(monkeypatch):
    m, board = machine()
    m.go((10, 0), never())
    lifts = sum(c.startswith("SP,1") for c in board.log)
    m.go((20, 0), never())
    assert sum(c.startswith("SP,1") for c in board.log) == lifts
    now = time.monotonic()
    monkeypatch.setattr(time, "monotonic", lambda: now + 51)
    m.go((30, 0), never())
    assert sum(c.startswith("SP,1") for c in board.log) == lifts + 1


def test_the_pen_counts_as_down_as_soon_as_lowering_starts():
    m, board = machine()
    board.on_command = lambda text: board.unplug() if text.startswith("SP,0") else None
    with pytest.raises(EbbLost):
        m.lower(PEN)
    assert m.pen_down


def test_a_garbled_answer_is_an_error_not_a_crash():
    m, board = machine()
    for text in ("0394", "x,y"):
        board.garble = text
        with pytest.raises(EbbError):
            m.check_power()


def test_go_always_lifts_first():
    m, board = machine()
    m.lower(PEN)
    m.go((30, 0), never())
    assert board.pen_up
    assert board.drawn == [[(0, 0)]]


def test_nudging_can_keep_the_hover_height():
    m, board = machine()
    m.set_height(6)
    for x in (1, 2, 9):
        m.go((x, 0), never(), hover=True)
        assert board.servo == servo_value(6)
    # small steps away from where it was lowered add up
    m.go((11, 0), never(), hover=True)
    assert board.servo == servo_value(17)


def test_a_lowered_pen_is_lifted_even_when_nudging():
    m, board = machine()
    m.lower(PEN)
    m.go((1, 0), never(), hover=True)
    assert board.pen_up


def test_stopping_slows_down_and_reports_the_distance():
    m, board = machine()
    stop = threading.Event()
    after(board, 20, stop.set)
    reached = m.run(Trajectory([(0, 0), (200, 0)], 200, 1524), stop)
    assert 0 < reached < 200
    assert m.position == pytest.approx((reached, 0), abs=0.02)
    assert from_steps(*board.where) == pytest.approx(m.position)
    speeds = [abs(int(c.split(",")[2])) / int(c.split(",")[1]) for c in board.log if c.startswith("SM")]
    # last slices get slower and slower: 200 mm/s is 16 steps per ms
    assert speeds[-1] < 4
    assert speeds[-1] < speeds[-3] < speeds[-6]


def test_a_finished_run_reports_its_whole_length():
    m, _ = machine()
    assert m.run(Trajectory([(0, 0), (20, 0)], 60, 1016), never()) == 20


def test_the_button_on_the_machine_stops_a_movement():
    m, board = machine()
    stop = threading.Event()
    after(board, 10, board.press_button)
    assert m.run(Trajectory([(0, 0), (300, 0)], 60, 1016), stop) < 100
    assert stop.is_set()


def test_a_press_between_two_movements_counts():
    m, board = machine()
    board.press_button()
    stop = threading.Event()
    m.go((1, 0), stop)
    assert stop.is_set()


def test_an_old_button_press_can_be_forgotten():
    m, board = machine()
    board.press_button()
    m.clear_button()
    m.go((100, 0), never())
    assert m.position == pytest.approx((100, 0))


def test_losing_motor_power_forgets_home():
    m, board = machine()
    after(board, 5, board.cut_power)
    with pytest.raises(PowerLost):
        m.run(Trajectory([(0, 0), (300, 0)], 60, 1016), never())
    assert not m.homed
    with pytest.raises(PowerLost):
        m.set_home()


def test_unplugging_forgets_home():
    m, board = machine()
    after(board, 5, board.unplug)
    with pytest.raises(EbbLost):
        m.run(Trajectory([(0, 0), (300, 0)], 60, 1016), never())
    assert not m.homed


def test_verify_notices_when_the_counters_disagree():
    m, board = machine()
    m.go((10, 10), never())
    m.verify()
    board.steps = (5, 5)
    with pytest.raises(PositionLost):
        m.verify()
    assert not m.homed


@pytest.mark.parametrize(
    "version, expected", [((3, 0, 2), ["SP,3", "ES"]), ((2, 8, 1), ["ES", "SP,1"])]
)
def test_emergency_lift(version, expected):
    m, board = machine(version=version)
    m.lower(PEN)
    before = len(board.log)
    m.emergency_lift()
    assert board.log[before:] == ["SC,4,27831", *expected]  # even from a low hover height
    assert board.pen_up
    assert not m.homed


def test_emergency_lift_after_unplugging_does_not_raise():
    m, board = machine()
    board.unplug()
    m.emergency_lift()
    assert not m.homed


def test_pen_can_be_lowered_again_after_an_emergency_lift():
    m, board = machine(version=(3, 0, 2))
    m.emergency_lift()
    m.set_home()
    m.lower(PEN)
    assert board.servo == servo_value(5)


def test_pen_speed_is_set_before_the_pen_first_moves():
    m, board = machine()
    m.lift(PEN)
    first_pen_move = next(i for i, c in enumerate(board.log) if c.startswith("SP"))
    assert {"SC,11,2157", "SC,12,1078"} <= set(board.log[:first_pen_move])
