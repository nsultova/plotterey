import time

import pytest

from plotterey.controller import Controller, Refused
from plotterey.ebb import Ebb
from plotterey.fake_ebb import FakeBoard

PEN = {"tip": 0.3, "up": 10, "down": 5}
LINE = [[20, 20], [60, 20]]


def one_pass(*strokes, name="Leaves"):
    return {"pen": PEN, "color": "#7a1420", "name": name, "strokes": list(strokes)}


class Bench:
    """A controller with a simulated plotter that can be plugged in and out."""

    def __init__(self, realtime=False, plugged=True):
        self.realtime = realtime
        self.board = FakeBoard(realtime=realtime) if plugged else None
        self.controller = Controller(lambda: Ebb(self.board) if self.board else None, simulated=True)

    def ready(self):
        self.controller.tick()
        self.controller.home().result(5)
        return self

    def plot(self, *passes):
        plan = self.controller.plan(list(passes))
        return self.controller.plot(plan["id"])

    def until(self, state):
        deadline = time.monotonic() + 10
        while self.controller.state()["job"]["state"] != state:
            assert time.monotonic() < deadline, self.controller.state()
            time.sleep(0.005)


@pytest.fixture
def bench():
    benches = []

    def make(**options):
        benches.append(Bench(**options))
        return benches[-1]

    yield make
    for b in benches:
        b.controller.close()


def test_without_a_plotter_the_state_says_so(bench):
    b = bench(plugged=False)
    b.controller.tick()
    state = b.controller.state()
    assert (state["connected"], state["homed"], state["job"]) == (False, False, None)
    with pytest.raises(Refused, match="not connected"):
        b.controller.home()


def test_the_plotter_is_found_when_plugged_in_later(bench):
    b = bench(plugged=False)
    b.controller.tick()
    b.board = FakeBoard()
    b.controller.tick()
    assert b.controller.state()["connected"]
    assert not b.controller.state()["homed"]
    assert not b.board.motors_on


def test_home_then_move(bench):
    b = bench().ready()
    b.controller.move(100, 50).result(5)
    assert b.controller.state()["position"] == [100, 50]


def test_only_the_latest_of_many_moves_is_made(bench):
    b = bench(realtime=True).ready()
    for x in range(10, 200, 10):
        last = b.controller.move(x, 0)
    last.result(5)
    assert b.controller.state()["position"] == [190, 0]
    assert b.board.log.count("QB") < 25


def test_plot_draws_the_plan_that_was_shown(bench):
    b = bench().ready()
    plan = b.controller.plan([one_pass(LINE)])
    b.controller.plot(plan["id"]).result(5)
    assert b.controller.state()["job"]["state"] == "done"
    assert b.board.drawn[0][-1] == (60, 20)
    with pytest.raises(Refused):
        b.controller.plot(plan["id"] + 1)


def test_plot_needs_home(bench):
    b = bench()
    b.controller.tick()
    plan = b.controller.plan([one_pass(LINE)])
    with pytest.raises(Refused, match="Home"):
        b.controller.plot(plan["id"])


def test_an_empty_plot_is_refused(bench):
    with pytest.raises(Refused, match="Nothing"):
        bench().ready().controller.plan([one_pass()])


def test_a_second_plot_is_refused_until_the_first_ends(bench):
    b = bench().ready()
    b.plot(one_pass(LINE), one_pass(LINE, name="Stem")).result(5)
    assert b.controller.state()["job"]["state"] == "swapping"
    with pytest.raises(Refused, match="already"):
        b.plot(one_pass(LINE))
    b.controller.resume().result(5)
    b.plot(one_pass(LINE)).result(5)


def test_nothing_else_moves_while_plotting(bench):
    b = bench(realtime=True).ready()
    b.plot(one_pass(LINE))
    for action in (lambda: b.controller.move(1, 1), lambda: b.controller.height(5), b.controller.release, b.controller.home):
        with pytest.raises(Refused):
            action()
    b.controller.abort()
    b.until("aborted")


def test_the_pen_can_be_moved_while_paused(bench):
    b = bench(realtime=True).ready()
    b.plot(one_pass(LINE))
    time.sleep(0.4)
    b.controller.pause()
    b.until("paused")
    b.controller.move(200, 200).result(5)
    b.controller.resume().result(10)
    assert b.controller.state()["job"]["state"] == "done"


def test_a_paused_plot_can_be_aborted(bench):
    b = bench(realtime=True).ready()
    b.plot(one_pass(LINE))
    b.controller.pause()
    b.until("paused")
    b.controller.abort().result(5)
    assert b.controller.state()["job"]["state"] == "aborted"


def test_unplugging_then_continuing(bench):
    b = bench().ready()
    seen = []

    def watch(text):
        if text.startswith("SM") and not b.board.pen_up:
            seen.append(text)
            if len(seen) == 10:
                b.board.unplug()

    b.board.on_command = watch
    b.plot(one_pass(LINE)).result(5)
    state = b.controller.state()
    assert (state["connected"], state["homed"]) == (False, False)
    assert (state["job"]["state"], state["job"]["lift_by_hand"]) == ("error", True)

    b.board = FakeBoard()
    b.controller.tick()
    with pytest.raises(Refused, match="Home"):
        b.controller.resume()
    b.controller.home().result(5)
    b.controller.resume(placement=at(0, 0)).result(5)
    assert b.controller.state()["job"]["state"] == "done"
    assert b.board.drawn[-1][-1] == (60, 20)


def test_unplugging_while_idle_is_noticed(bench):
    b = bench().ready()
    b.board.unplug()
    b.board = None
    b.controller.tick()
    b.controller.tick()
    assert not b.controller.state()["connected"]


def test_dry_run_can_be_stopped(bench):
    b = bench(realtime=True).ready()
    running = b.controller.dry_run([[[100, 100], [400, 100]]])
    assert b.controller.state()["busy"]
    b.controller.pause()
    running.result(5)
    assert not b.controller.state()["busy"]
    assert b.board.drawn == []


def test_trying_the_pen_touches_once_and_lifts(bench):
    b = bench().ready()
    b.controller.test_pen(PEN).result(5)
    assert len(b.board.drawn) == 1
    assert b.board.pen_up


def test_a_pen_left_down_is_lifted_when_nobody_is_watching(bench):
    b = bench().ready()
    b.controller.height(5).result(5)
    b.controller.unwatched().result(5)
    assert b.controller.state()["height"] == 17


def test_a_running_plot_goes_on_when_nobody_is_watching(bench):
    b = bench(realtime=True).ready()
    work = b.plot(one_pass(LINE))
    b.controller.unwatched()
    work.result(10)
    assert b.controller.state()["job"]["state"] == "done"


def test_the_resting_spot_is_used(bench):
    b = bench().ready()
    b.controller.park(200, 100)
    b.plot(one_pass(LINE)).result(5)
    assert b.controller.state()["position"] == [200, 100]
    with pytest.raises(Refused):
        b.controller.park(500, 0)


def test_closing_while_drawing_lifts_the_pen(bench):
    b = bench(realtime=True).ready()
    b.plot(one_pass(LINE))
    while b.board.pen_up:
        time.sleep(0.005)
    b.controller.close()
    assert b.board.pen_up


def test_a_pen_that_would_drag_while_travelling_is_refused(bench):
    b = bench().ready()
    for up, down in [(5, 5), (4, 6), (18, 5), (10, -1)]:
        with pytest.raises(Refused, match="lift"):
            b.controller.plan([{**one_pass(LINE), "pen": {"tip": 0.3, "up": up, "down": down}}])


def test_every_home_has_its_own_name(bench):
    b = bench()
    b.controller.tick()
    assert b.controller.state()["home"] is None
    b.controller.home().result(5)
    first = b.controller.state()["home"]
    b.controller.home().result(5)
    assert first and b.controller.state()["home"] not in (None, first)
    b.controller.release().result(5)
    assert b.controller.state()["home"] is None


def at(x, y, angle=0):
    return {"angle": angle, "x": x, "y": y}


def test_continuing_with_a_new_alignment_and_new_pens(bench):
    b = bench().ready()
    plan = b.controller.plan([one_pass(LINE), one_pass(LINE, name="Stem")])
    b.controller.plot(plan["id"], at(10, 10)).result(5)
    with pytest.raises(Refused, match="reach"):
        b.controller.resume(placement=at(410, 10))
    with pytest.raises(Refused, match="lift"):
        b.controller.resume(pens=[PEN, {"tip": 1, "up": 3, "down": 5}])
    assert b.controller.state()["job"]["state"] == "swapping"
    pens = [PEN, {"tip": 1, "up": 12, "down": 3}]
    b.controller.resume(placement=at(10, 40), pens=pens).result(5)
    assert b.board.drawn[1][0][1] == pytest.approx(50)
    assert b.controller.state()["job"]["placement"] == at(10, 40)
    assert "SC,5,13027" in b.board.log


def test_after_a_new_home_the_place_must_be_given_again(bench):
    b = bench().ready()
    b.plot(one_pass(LINE), one_pass(LINE, name="Stem")).result(5)
    b.controller.release().result(5)
    b.controller.home().result(5)
    assert b.controller.state()["job"]["needs_placement"]
    with pytest.raises(Refused, match="[Aa]lign"):
        b.controller.resume()
    b.controller.resume(placement=at(0, 0)).result(5)
    assert not b.controller.state()["job"]["needs_placement"]


def test_dragging_the_arm_never_draws(bench):
    b = bench().ready()
    b.controller.height(4).result(5)
    b.board.travels.clear()
    for x in range(5, 45, 5):
        b.controller.move(x, 0).result(5)
    assert min(servo for servo, mm in b.board.travels if mm > 0) == 27831


def test_unplugging_with_the_pen_set_low_asks_to_lift_by_hand(bench):
    b = bench().ready()
    b.controller.height(5).result(5)
    b.board.unplug()
    b.controller.tick()
    assert b.controller.state()["lift_by_hand"]
    b.board = FakeBoard()
    b.controller.tick()
    b.controller.home().result(5)
    assert not b.controller.state()["lift_by_hand"]


def test_a_garbled_answer_does_not_end_the_connection_for_good(bench):
    b = bench().ready()
    b.board.garble = "0394"
    b.controller.tick()
    assert not b.controller.state()["homed"]
    b.controller.tick()
    b.controller.home().result(5)
    assert b.controller.state()["homed"]


def test_aborting_right_after_a_pause_keeps_the_plotter_occupied(bench):
    b = bench(realtime=True).ready()
    b.plot(one_pass(LINE))
    time.sleep(0.5)
    b.controller.pause()
    b.until("paused")
    done = b.controller.abort()
    time.sleep(0.05)
    assert done.done() or b.controller.state()["busy"]
    done.result(5)
    assert b.controller.state()["job"]["state"] == "aborted"


def test_the_running_plan_can_be_asked_for(bench):
    b = bench().ready()
    with pytest.raises(Refused):
        b.controller.job_plan()
    b.plot(one_pass(LINE)).result(5)
    running = b.controller.job_plan()
    assert running["id"] == b.controller.state()["job"]["id"]
    assert running["events"][1]["pts"][-1] == [60, 20]
