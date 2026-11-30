"""Simulated monitor boards, for developing without hardware.

The boards run on a python-can virtual bus in their own thread and follow
the firmware's behavior from the spec: telemetry at the sample period (fast)
and 1 Hz (slow), commands accepted only with the right ID and signature,
identify, sample-period changes and accumulator resets. Accumulators aren't
reset at startup, like the firmware.

Scenarios, so every dashboard state shows up:
  0-5, 8  charging, at different points in the charge
  3       charging over the 6 A limit
  6       finished, floating at a trickle
  7       discharging (on a load tester)
  9       sensor fault: status frames only, SENSOR_FAULT set
  10      flaky: goes quiet for 8 s every 40 s
  11      missing: never transmits
"""

from __future__ import annotations

import logging
import math
import random
import threading
import time
from dataclasses import dataclass, field

import can

from . import protocol as p

log = logging.getLogger(__name__)

SIM_CHANNEL = "juice-sim"
CHARGE_CYCLE_S = 3 * 3600  # a full simulated charge


@dataclass
class SimBoard:
    node_id: int
    scenario: str
    progress: float  # 0..1 through a charge
    charge_uah: float = 0.0
    energy_mwh: float = 0.0
    period_ms: int = p.SAMPLE_PERIOD_DEFAULT_MS
    identify_until: float = 0.0
    app_status: int = 0
    next_fast: float = 0.0
    next_slow: float = 0.0
    rng: random.Random = field(default_factory=random.Random)

    def reading(self, t: float) -> tuple[float, float]:
        """(volts, amps) now. Positive amps = charging."""
        n = self.rng.gauss(0, 1)
        if self.scenario == "discharging":
            return 12.1 - 0.4 * self.progress + 0.01 * n, -1.2 + 0.02 * n
        if self.scenario == "float":
            return 13.62 + 0.005 * n, 0.06 + 0.01 * n
        limit = 6.3 if self.scenario == "over_limit" else 5.6
        x = self.progress
        if x < 0.55:  # constant current, voltage climbing
            volts = 12.2 + 2.2 * (x / 0.55) ** 1.6
            amps = limit
        else:  # constant voltage, current tapering
            volts = 14.4
            amps = 0.15 + (limit - 0.15) * math.exp(-(x - 0.55) * 9)
        return volts + 0.008 * n, amps + 0.03 * n


class Simulator:
    def __init__(self, channel: str = SIM_CHANNEL, speed: float = 1.0, seed: int = 973) -> None:
        self.channel = channel
        self.speed = speed
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        rng = random.Random(seed)
        scenarios = {
            3: "over_limit",
            6: "float",
            7: "discharging",
            9: "sensor_fault",
            10: "flaky",
            11: "missing",
        }
        self.boards = [
            SimBoard(
                node_id=n,
                scenario=scenarios.get(n, "charging"),
                progress=rng.uniform(0.05, 0.85),
                charge_uah=rng.uniform(0, 4e6),
                energy_mwh=rng.uniform(0, 60e3),
                rng=random.Random(seed + n),
            )
            for n in range(12)
        ]
        self.boards[9].app_status = p.APP_SENSOR_FAULT

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="juice-sim", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=3)

    def _run(self) -> None:
        bus = can.Bus(interface="virtual", channel=self.channel, receive_own_messages=False)
        last = time.monotonic()
        t0 = last
        try:
            while not self._stop.is_set():
                now = time.monotonic()
                dt = now - last
                last = now
                while (msg := bus.recv(timeout=0)) is not None:
                    self._command(msg, now)
                for b in self.boards:
                    self._step(bus, b, now, now - t0, dt)
                time.sleep(0.005)
        finally:
            bus.shutdown()

    def _quiet(self, b: SimBoard, elapsed: float) -> bool:
        if b.scenario == "missing":
            return True
        if b.scenario == "flaky":
            return (elapsed + b.node_id) % 40 > 32
        return False

    def _step(self, bus: can.BusABC, b: SimBoard, now: float, elapsed: float, dt: float) -> None:
        if b.scenario not in ("float", "discharging", "sensor_fault"):
            b.progress = min(1.0, b.progress + dt * self.speed / CHARGE_CYCLE_S)
        elif b.scenario == "discharging":
            b.progress = (b.progress + dt * self.speed / 1800) % 1.0
        has_sensor = b.scenario != "sensor_fault"
        volts, amps = b.reading(elapsed) if has_sensor else (0.0, 0.0)
        if has_sensor:
            b.charge_uah += amps * 1000 * dt * self.speed / 3.6
            b.energy_mwh += abs(volts * amps) * 1000 * dt * self.speed / 3600
        if self._quiet(b, elapsed):
            b.next_fast = b.next_slow = 0.0
            return
        def send(mtype: p.MsgType, data: bytes) -> None:
            try:
                bus.send(can.Message(arbitration_id=p.telemetry_id(mtype, b.node_id), data=data, is_extended_id=False))
            except can.CanError:
                pass
        if now >= b.next_fast:
            b.next_fast = now + b.period_ms / 1000
            if has_sensor:
                mv = max(0, int(volts * 1000))
                ma = int(amps * 1000)
                send("vi", p.encode_vi(mv, ma))
                temp = 27.0 + 1.1 * abs(amps) + b.rng.gauss(0, 0.1)
                send("pt", p.encode_pt(int(abs(volts * amps) * 1000), int(temp * 10)))
        if now >= b.next_slow:
            b.next_slow = now + p.SLOW_PERIOD_MS / 1000
            if has_sensor:
                send("acc", p.encode_acc(int(b.charge_uah), int(b.energy_mwh)))
            diag = 0x0000 if not has_sensor else 0x0001 | (0x0002 if b.rng.random() < 0.5 else 0)
            send("status", p.encode_status(diag, b.app_status, 1, 0))

    def _command(self, msg: can.Message, now: float) -> None:
        if msg.is_extended_id or not p.CMD_BASE <= msg.arbitration_id < p.CMD_BASE + p.NODE_COUNT:
            return
        node = msg.arbitration_id - p.CMD_BASE
        data = bytes(msg.data)
        if node >= len(self.boards) or len(data) != 8 or data[4:8] != p.SIGNATURE:
            return
        b = self.boards[node]
        if b.scenario == "missing":
            return
        op, param = data[0], int.from_bytes(data[1:3], "little")
        if op == p.OP_RESET_ACCUMULATORS:
            if b.scenario == "sensor_fault":
                b.app_status |= p.APP_RESET_FAULT
            else:
                b.charge_uah = b.energy_mwh = 0.0
                b.app_status &= ~p.APP_RESET_FAULT
                if b.scenario != "discharging":
                    b.progress = 0.0  # a fresh battery on the charger
        elif op == p.OP_IDENTIFY:
            dur = min(param or p.IDENTIFY_DEFAULT_MS, p.IDENTIFY_MAX_MS)
            b.identify_until = now + dur / 1000
            log.info("sim: node %d identify for %d ms", node, dur)
        elif op == p.OP_SET_SAMPLE_PERIOD:
            if p.SAMPLE_PERIOD_MIN_MS <= param <= p.SAMPLE_PERIOD_MAX_MS:
                b.period_ms = param
                b.next_fast = 0.0
