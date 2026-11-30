"""The Juice service: wires the CAN transport, decoder, node manager,
storage, alerts and commands together, and runs the periodic jobs."""

from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from typing import Any

from . import __version__
from . import protocol as p
from .alerts import AlertEngine
from .commands import CommandService
from .config import Config, Settings
from .health import probe_interface
from .nodes import NodeManager
from .store import Store
from .transport import CanTransport, RxFrame, now_ms

log = logging.getLogger(__name__)

BAD_FRAME_LOG_PER_S = 20  # stored malformed/unknown frames per second, at most


class JuiceService:
    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg
        self.started_ms = now_ms()
        self.store = Store(cfg.storage.path)
        saved = self.store.load_settings()
        try:
            self.settings = Settings.from_json(saved, cfg.settings) if saved else cfg.settings
        except ValueError:
            log.exception("saved settings are invalid; using the config file's")
            self.settings = cfg.settings
        self.nodes = NodeManager(self.settings, self.started_ms)
        self.transport = CanTransport(cfg.can, on_state=self._on_transport_state)
        self.commands = CommandService(self.transport, self.store, self.nodes, on_change=self.poke)
        self.alerts = AlertEngine(self.nodes, self.settings)
        self.interface: dict[str, Any] | None = None
        self.counts = {"telemetry": 0, "malformed": 0, "unknown": 0, "foreign_command": 0}
        self._last_recorded: dict[tuple[int, str], int] = {}
        self._bad_logged: deque[float] = deque(maxlen=BAD_FRAME_LOG_PER_S)
        self._drop_marks: deque[tuple[float, int, int]] = deque(maxlen=200)
        self._tasks: list[asyncio.Task] = []
        self._changed = asyncio.Event()
        self.simulator = None

    # --- lifecycle ---------------------------------------------------------

    async def start(self) -> None:
        loop = asyncio.get_running_loop()
        self._changed = asyncio.Event()
        self.store.start()
        self.event("info", "startup", None, f"Juice {__version__} started", {"version": __version__, "can": self.cfg.can.channel})
        if self.cfg.simulate:
            from .sim import Simulator

            self.simulator = Simulator(channel=self.cfg.can.channel)
            self.simulator.start()
        self.transport.start(loop)
        self._tasks = [
            asyncio.create_task(self._consume(), name="consume"),
            asyncio.create_task(self._every(0.25, self._tick), name="tick"),
            asyncio.create_task(self._every(2.0, self._probe), name="probe"),
            asyncio.create_task(self._every(3600.0, self._prune, delay=60.0), name="prune"),
        ]

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self.transport.stop()
        if self.simulator:
            self.simulator.stop()
        self.event("info", "shutdown", None, "Juice stopped")
        self.store.close()

    async def _every(self, period: float, fn, delay: float = 0.0) -> None:
        if delay:
            await asyncio.sleep(delay)
        while True:
            try:
                res = fn()
                if asyncio.iscoroutine(res):
                    await res
            except Exception:  # noqa: BLE001 - keep the job running
                log.exception("periodic job %s failed", getattr(fn, "__name__", fn))
            await asyncio.sleep(period)

    def poke(self) -> None:
        """Something changed that the dashboard should hear about now."""
        self._changed.set()

    def event(self, level: str, code: str, node_id: int | None, message: str, detail: dict | None = None) -> None:
        self.store.add_event(now_ms(), level, code, node_id, message, detail)

    def _on_transport_state(self, state: str, error: str | None) -> None:
        level = "info" if state in ("up", "opening", "closed") else "critical"
        if state == "opening" and error is None:
            return
        self.event(level, "can_" + state, None, f"CAN interface {self.cfg.can.channel} {state}" + (f": {error}" if error else ""))
        self.poke()

    # --- receive path ------------------------------------------------------

    async def _consume(self) -> None:
        q = None
        while q is None:
            q = self.transport.queue
            if q is None:
                await asyncio.sleep(0.05)
        while True:
            frame = await q.get()
            try:
                self.handle_frame(frame)
            except Exception:  # noqa: BLE001 - one bad frame mustn't stop the loop
                log.exception("failed to handle frame %03x", frame.can_id)

    def handle_frame(self, f: RxFrame) -> None:
        d = p.decode_frame(f.can_id, f.data, is_extended=f.is_extended, is_remote=f.is_remote, is_fd=f.is_fd)
        if d.kind == "telemetry":
            self.counts["telemetry"] += 1
            for code, node, detail in self.nodes.update(d, f.ts_ms):
                self._node_event(code, node, detail, f.ts_ms)
            node_state = self.nodes.nodes[d.node_id]
            fw = self.nodes.firmware(node_state)
            if self._should_record(d.node_id, d.msg_type, f.ts_ms) or d.quality:
                self.store.add_sample(
                    f.ts_ms, d.node_id, f.can_id, d.msg_type, f.data, d.values,
                    None if fw is None else f"{fw[0]}.{fw[1]}", d.quality,
                )
            return
        if d.kind == "command":
            # Commands from something other than this Pi (we don't receive
            # our own). Worth knowing about: two masters on one bus.
            self.counts["foreign_command"] += 1
            self._log_bad(f, "command", "command frame from another sender")
            return
        self.counts[d.kind] += 1
        self._log_bad(f, d.kind, d.reason)

    def _should_record(self, node: int, mtype: str, ts: int) -> bool:
        period = self.cfg.storage.record_period_ms
        if period <= 0:
            return True
        key = (node, mtype)
        last = self._last_recorded.get(key)
        if last is None or ts - last >= period * 0.9:
            self._last_recorded[key] = ts
            return True
        return False

    def _log_bad(self, f: RxFrame, kind: str, reason: str | None) -> None:
        t = time.monotonic()
        if len(self._bad_logged) == self._bad_logged.maxlen and t - self._bad_logged[0] < 1.0:
            return  # rate-limited; still counted
        self._bad_logged.append(t)
        self.store.add_bad_frame(f.ts_ms, f.can_id, f.is_extended, f.is_remote, f.data, kind, reason)

    def _node_event(self, code: str, node: int, detail: dict, ts: int) -> None:
        label = self.settings.label(node)
        if code == "first_seen":
            self.store.add_event(ts, "info", "node_first_seen", node, f"{label}: first telemetry")
        elif code == "back":
            self.store.add_event(ts, "info", "node_back", node, f"{label}: telemetry back")
        elif code == "status_changed":
            after = detail["after"]
            self.store.add_status_snapshot(ts, node, after, p.diag_faults(after["diag"]), p.app_faults(after["app_status"]))
        self.poke()

    # --- periodic jobs -----------------------------------------------------

    def _tick(self) -> None:
        now = now_ms()
        self.commands.check(now)
        raised, cleared = self.alerts.evaluate(now, self._system_inputs())
        for a in raised:
            self.store.add_event(now, a.level, "alert:" + a.code, a.node_id, a.message)
        for a in cleared:
            self.store.add_event(now, "info", "cleared:" + a.code, a.node_id, f"Cleared: {a.message}")
        if raised or cleared:
            self.poke()

    def _system_inputs(self) -> dict[str, Any]:
        t = time.monotonic()
        self._drop_marks.append((t, self.transport.dropped, self.store.dropped))
        while self._drop_marks and t - self._drop_marks[0][0] > 60:
            self._drop_marks.popleft()
        first = self._drop_marks[0]
        return {
            "transport": self.transport.stats(),
            "interface": self.interface,
            "rx_dropped_recently": self.transport.dropped > first[1],
            "db_dropped_recently": self.store.dropped > first[2],
        }

    async def _probe(self) -> None:
        self.interface = await asyncio.to_thread(probe_interface, self.cfg.can)

    async def _prune(self) -> None:
        cutoff = now_ms() - self.cfg.storage.retention_days * 86_400_000
        n = await asyncio.to_thread(self.store.prune, cutoff)
        if n:
            log.info("pruned %d old rows", n)

    # --- API helpers -------------------------------------------------------

    def snapshot(self) -> dict[str, Any]:
        now = now_ms()
        channels = [
            self.nodes.snapshot(n, now)
            for n in self.nodes.nodes.values()
            if self.nodes.is_expected(n.node_id) or n.first_seen_ms is not None
        ]
        return {
            "now_ms": now,
            "started_ms": self.started_ms,
            "version": __version__,
            "simulated": self.cfg.simulate,
            "transport": self.transport.stats(),
            "interface": self.interface,
            "counts": dict(self.counts),
            "store": {
                "path": self.cfg.storage.path,
                "size_bytes": self.store.size_bytes(),
                "backlog": self.store.backlog,
                "dropped": self.store.dropped,
                "record_period_ms": self.cfg.storage.record_period_ms,
                "retention_days": self.cfg.storage.retention_days,
            },
            "alerts": self.alerts.list(),
            "current_limit_a": self.settings.current_limit_a,
            "channels": channels,
        }

    def update_settings(self, data: dict[str, Any]) -> Settings:
        new = Settings.from_json(data, self.settings)
        # Update in place: the node manager and alert engine hold this object.
        for key, value in vars(new).items():
            setattr(self.settings, key, value)
        self.store.save_settings(self.settings.to_json())
        self.event("info", "settings_changed", None, "Settings changed", {"changes": data})
        self.poke()
        return self.settings

    async def wait_changed(self, timeout: float) -> None:
        try:
            await asyncio.wait_for(self._changed.wait(), timeout)
        except asyncio.TimeoutError:
            pass
        self._changed.clear()
