"""The CAN transport: owns the python-can bus (SocketCAN on the Pi, a virtual
bus for the simulator), receives frames on its own thread, and hands them to
the asyncio side through a bounded queue. It reopens the bus when the
interface goes away, and counts everything that goes wrong."""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections import deque
from dataclasses import dataclass
from typing import Callable

import can

from .config import CanConfig

log = logging.getLogger(__name__)

# SocketCAN error-frame classes (linux/can/error.h), in the error frame's ID.
ERR_CLASSES = {
    0x001: "tx_timeout",
    0x002: "lost_arbitration",
    0x004: "controller",
    0x008: "protocol",
    0x010: "transceiver",
    0x020: "no_ack",
    0x040: "bus_off",
    0x080: "bus_error",
    0x100: "restarted",
}
# Controller problems, in data[1] of a "controller" error frame.
CTRL_PROBLEMS = {
    0x01: "rx_overflow",
    0x02: "tx_overflow",
    0x04: "rx_warning",
    0x08: "tx_warning",
    0x10: "rx_passive",
    0x20: "tx_passive",
    0x40: "active",
}


@dataclass
class RxFrame:
    ts_ms: int  # UTC, stamped on the receive thread
    can_id: int
    data: bytes
    is_extended: bool
    is_remote: bool
    is_fd: bool


def now_ms() -> int:
    return time.time_ns() // 1_000_000


class CanTransport:
    def __init__(self, cfg: CanConfig, on_state: Callable[[str, str | None], None] | None = None) -> None:
        self.cfg = cfg
        self.state = "closed"  # closed, opening, up, down
        self.error: str | None = None
        self.on_state = on_state
        self._bus: can.BusABC | None = None
        self._bus_lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self.queue: asyncio.Queue[RxFrame] | None = None
        # Counters
        self.rx_frames = 0
        self.tx_frames = 0
        self.tx_errors = 0
        self.dropped = 0  # receive queue full
        self.error_frames = 0
        self.error_classes: dict[str, int] = {}
        self.controller_problems: dict[str, int] = {}
        self.opened_count = 0
        self._rx_times: deque[float] = deque(maxlen=4096)

    # --- lifecycle ---------------------------------------------------------

    def start(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop
        self.queue = asyncio.Queue(maxsize=self.cfg.rx_queue_size)
        self._thread = threading.Thread(target=self._run, name="juice-can-rx", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=3)
        self._close_bus()

    def _set_state(self, state: str, error: str | None = None) -> None:
        if state == self.state and error == self.error:
            return
        self.state, self.error = state, error
        if self.on_state and self._loop:
            self._loop.call_soon_threadsafe(self.on_state, state, error)

    def _open_bus(self) -> can.BusABC:
        kwargs: dict = {"interface": self.cfg.interface, "channel": self.cfg.channel}
        if self.cfg.interface == "virtual":
            kwargs["receive_own_messages"] = False
        # On SocketCAN the bitrate is set by the OS (see deploy/), not here;
        # Juice checks it instead of changing it.
        return can.Bus(**kwargs)

    def _close_bus(self) -> None:
        with self._bus_lock:
            if self._bus is not None:
                try:
                    self._bus.shutdown()
                except Exception:  # noqa: BLE001 - closing a broken bus
                    pass
                self._bus = None

    def _run(self) -> None:
        while not self._stop.is_set():
            self._set_state("opening", self.error)
            try:
                bus = self._open_bus()
            except Exception as e:  # noqa: BLE001 - any open failure means "down"
                self._set_state("down", f"could not open {self.cfg.channel}: {e}")
                self._stop.wait(self.cfg.reopen_s)
                continue
            with self._bus_lock:
                self._bus = bus
            self.opened_count += 1
            self._set_state("up")
            try:
                while not self._stop.is_set():
                    msg = bus.recv(timeout=0.5)
                    if msg is not None:
                        self._handle(msg)
            except Exception as e:  # noqa: BLE001 - e.g. ENETDOWN when the interface goes down
                if not self._stop.is_set():
                    log.warning("CAN receive failed: %s", e)
                    self._set_state("down", f"receive failed: {e}")
            finally:
                self._close_bus()
            self._stop.wait(self.cfg.reopen_s)
        self._set_state("closed")

    def _handle(self, msg: can.Message) -> None:
        ts = now_ms()
        if msg.is_error_frame:
            self.error_frames += 1
            for bit, name in ERR_CLASSES.items():
                if msg.arbitration_id & bit:
                    self.error_classes[name] = self.error_classes.get(name, 0) + 1
            if msg.arbitration_id & 0x004 and len(msg.data) > 1:
                for bit, name in CTRL_PROBLEMS.items():
                    if msg.data[1] & bit:
                        self.controller_problems[name] = self.controller_problems.get(name, 0) + 1
            return
        self.rx_frames += 1
        self._rx_times.append(time.monotonic())
        frame = RxFrame(
            ts_ms=ts,
            can_id=msg.arbitration_id,
            data=bytes(msg.data),
            is_extended=msg.is_extended_id,
            is_remote=msg.is_remote_frame,
            is_fd=bool(getattr(msg, "is_fd", False)),
        )
        if self._loop is not None:
            self._loop.call_soon_threadsafe(self._enqueue, frame)

    def _enqueue(self, frame: RxFrame) -> None:
        assert self.queue is not None
        try:
            self.queue.put_nowait(frame)
        except asyncio.QueueFull:
            self.dropped += 1

    # --- transmit ----------------------------------------------------------

    def send(self, can_id: int, data: bytes) -> str | None:
        """Send one standard-ID data frame. Returns None on success or the
        error text. A successful send only means the frame was queued
        locally, not that a board acted on it."""
        with self._bus_lock:
            bus = self._bus
            if bus is None:
                self.tx_errors += 1
                return f"CAN interface is {self.state}"
            try:
                bus.send(can.Message(arbitration_id=can_id, data=data, is_extended_id=False), timeout=0.5)
            except Exception as e:  # noqa: BLE001 - can.CanError, OSError (ENOBUFS)...
                self.tx_errors += 1
                return str(e) or e.__class__.__name__
        self.tx_frames += 1
        return None

    # --- stats -------------------------------------------------------------

    def rx_rate(self, window_s: float = 2.0) -> float:
        cutoff = time.monotonic() - window_s
        n = sum(1 for t in self._rx_times if t >= cutoff)
        return n / window_s

    def stats(self) -> dict:
        return {
            "interface": self.cfg.interface,
            "channel": self.cfg.channel,
            "state": self.state,
            "error": self.error,
            "rx_frames": self.rx_frames,
            "rx_rate": round(self.rx_rate(), 1),
            "tx_frames": self.tx_frames,
            "tx_errors": self.tx_errors,
            "dropped": self.dropped,
            "error_frames": self.error_frames,
            "error_classes": dict(self.error_classes),
            "controller_problems": dict(self.controller_problems),
            "queue": self.queue.qsize() if self.queue else 0,
            "opened_count": self.opened_count,
        }
