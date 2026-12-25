from types import SimpleNamespace

import pytest

from plotterey import ebb
from plotterey.ebb import Ebb, EbbError, EbbLost
from plotterey.fake_ebb import FakeBoard


class Script:
    """A transport that answers with fixed lines."""

    def __init__(self, *lines):
        self.lines = [b"EBBv13_and_above EB Firmware Version 2.8.1\r\n", *lines]

    def write(self, data):
        pass

    def readline(self):
        return self.lines.pop(0) if self.lines else b""

    def close(self):
        pass


def connected(**options):
    board = FakeBoard(**options)
    return Ebb(board), board


def test_version_is_read_on_connecting():
    assert Ebb(Script()).version == (2, 8, 1)


def test_something_other_than_a_plotter_is_refused():
    transport = Script()
    transport.lines = [b"hello\r\n", b"hello\r\n"]
    with pytest.raises(EbbError, match="not an AxiDraw"):
        Ebb(transport)


def test_leftover_text_before_the_version_is_skipped():
    transport = Script()
    transport.lines.insert(0, b"OK\r\n")
    assert Ebb(transport).version == (2, 8, 1)


def test_ok_after_a_query_does_not_leak_into_the_next_reply():
    board = Ebb(Script(b"1421,-429\n", b"\rOK\r\n", b"0A\r\n", b"OK\r\n"))
    assert board.query("QS") == "1421,-429"
    assert board.query("QG") == "0A"
    board.command("SM,25,1,1")


def test_leftover_text_on_the_line_does_not_stop_connecting():
    board = FakeBoard()
    board.leftover = b"(S:2853"  # seen on the real plotter
    link = Ebb(board)
    assert link.version == (2, 8, 1)
    assert link.query("QS") == "0,0"


def test_error_reply_is_raised_with_the_command():
    board = Ebb(Script(b"!0 Err: <axis1> step rate too high\r\n"))
    with pytest.raises(EbbError, match="SM,1,100,0.*too high"):
        board.command("SM,1,100,0")


def test_silence_means_the_plotter_is_gone():
    board = Ebb(Script())
    with pytest.raises(EbbLost):
        board.query("QS")


def test_unplugging_means_the_plotter_is_gone():
    link, board = connected()
    board.unplug()
    with pytest.raises(EbbLost):
        link.command("SM,25,1,1")


def test_simulated_board_counts_steps_and_em_zeroes_them():
    link, board = connected()
    link.command("SM,25,100,-40")
    assert link.query("QS") == "100,-40"
    link.command("EM,1,1")
    assert link.query("QS") == "0,0"
    assert board.motors_on


def test_simulated_board_refuses_too_many_steps():
    link, board = connected()
    link.command("SM,25,625,0")
    with pytest.raises(EbbError, match="too high"):
        link.command("SM,25,626,0")
    assert board.steps == (625, 0)


def test_simulated_board_records_lines_only_with_the_pen_down():
    link, board = connected()
    link.command("SC,4,20000")
    link.command("SC,5,15000")
    link.command("SM,100,800,800")
    link.command("SP,0,100")
    assert (board.pen_up, board.servo) == (False, 15000)
    link.command("SM,100,800,800")
    link.command("SP,1,100")
    assert (board.pen_up, board.servo) == (True, 20000)
    link.command("SM,100,800,-800")
    assert board.drawn == [[(10.0, 0.0), (20.0, 0.0)]]


def test_simulated_button_is_reported_once():
    link, board = connected()
    board.press_button()
    assert link.query("QB") == "1"
    assert link.query("QB") == "0"


def test_simulated_power_cut_shows_in_the_voltage():
    link, board = connected()
    assert int(link.query("QC").split(",")[1]) > 250
    board.cut_power()
    assert int(link.query("QC").split(",")[1]) < 50


def test_emergency_lift_only_exists_on_newer_firmware():
    link, board = connected(version=(2, 8, 1))
    with pytest.raises(EbbError):
        link.command("SP,3")
    link, board = connected(version=(3, 0, 2))
    link.command("SC,4,20000")
    link.command("SP,3")
    link.command("SP,0")
    assert board.servo == 20000


def test_port_is_found_by_its_usb_id(monkeypatch):
    ports = [
        SimpleNamespace(vid=0x1234, pid=0x0001, device="/dev/ttyUSB0"),
        SimpleNamespace(vid=0x04D8, pid=0xFD92, device="/dev/ttyACM3"),
    ]
    monkeypatch.setattr(ebb, "comports", lambda: ports)
    assert ebb.find_port() == "/dev/ttyACM3"
    monkeypatch.setattr(ebb, "comports", lambda: ports[:1])
    assert ebb.find_port() is None
