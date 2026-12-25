"""Talk to the plotter's control board (EiBotBoard). Protocol only: send, reply, errors."""

import re

import serial
from serial.tools.list_ports import comports

USB_ID = (0x04D8, 0xFD92)
TIMEOUT = 2.0
# Queries the board ends with an extra OK line, unlike V and QG.
_ENDS_WITH_OK = {"QS", "QC", "QB", "QP", "ES"}


class EbbError(Exception):
    """The board refused a command or answered something unexpected."""


class EbbLost(EbbError):
    """The connection is gone."""


class Ebb:
    def __init__(self, transport):
        self._transport = transport
        self.version = self._read_version()

    def _read_version(self) -> tuple[int, int, int]:
        reply = ""
        self._send("V")
        for _ in range(3):  # there may be a line, or an unfinished command, left from before
            try:
                reply = self._receive("V")
            except EbbLost:
                if reply:
                    break  # it did say something, just not what an AxiDraw says
                raise
            except EbbError as error:  # our V was taken as the end of that command: ask again
                reply = str(error)
                self._send("V")
                continue
            found = re.search(r"EBB.*Firmware Version (\d+)\.(\d+)\.(\d+)", reply)
            if found:
                return tuple(int(n) for n in found.groups())
        raise EbbError(f"This is not an AxiDraw (it answered {reply!r})")

    def _send(self, text: str) -> None:
        try:
            self._transport.write(f"{text}\r".encode("ascii"))
        except OSError as error:
            raise EbbLost("The plotter is not connected") from error

    def _receive(self, text: str) -> str:
        try:
            line = self._transport.readline()
        except OSError as error:
            raise EbbLost("The plotter is not connected") from error
        if not line:
            raise EbbLost("The plotter stopped answering")
        reply = line.decode("ascii", "replace").strip()
        if "!" in reply:
            raise EbbError(f"{text}: {reply}")
        return reply

    def _expect_ok(self, text: str) -> None:
        reply = self._receive(text)
        if reply != "OK":
            raise EbbError(f"{text}: expected OK, got {reply!r}")

    def command(self, text: str) -> None:
        self._send(text)
        self._expect_ok(text)

    def query(self, text: str) -> str:
        self._send(text)
        reply = self._receive(text)
        if text.split(",")[0] in _ENDS_WITH_OK:
            self._expect_ok(text)
        return reply

    def close(self) -> None:
        try:
            self._transport.close()
        except OSError:
            pass


def find_port() -> str | None:
    return next((p.device for p in comports() if (p.vid, p.pid) == USB_ID), None)


def open_port(path: str) -> Ebb:
    try:
        port = serial.Serial(path, timeout=TIMEOUT, write_timeout=TIMEOUT, exclusive=True)
        port.reset_input_buffer()
    except OSError as error:
        raise EbbLost(f"Could not open {path}: {error}") from error
    try:
        return Ebb(port)
    except EbbError:
        port.close()
        raise
