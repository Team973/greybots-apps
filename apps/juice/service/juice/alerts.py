"""Alerts: conditions evaluated a few times a second over the node and
interface state. Each alert is keyed by (code, node); raising and clearing
are logged as events. Threshold alerts (current, voltage) must hold for the
debounce time first, so one noisy sample doesn't raise them."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .config import Settings
from .nodes import NodeManager
from .protocol import APP_FLAGS, diag_faults

CRITICAL = "critical"
WARNING = "warning"
INFO = "info"

_CLASS_NAMES = {"vi": "voltage/current", "pt": "power/temperature", "acc": "charge/energy", "status": "status"}
_DIAG_TEXT = {
    "ENERGYOF": "energy accumulator overflow",
    "CHARGEOF": "charge accumulator overflow",
    "MATHOF": "math overflow",
    "TMPOL": "sensor temperature over limit",
    "CURRENTOL": "current over limit",
    "CURRENTUL": "current under limit",
    "BUSOL": "bus voltage over limit",
    "BUSUL": "bus voltage under limit",
    "POL": "polarity indication",
    "MEMSTAT": "trim-memory checksum error",
}


@dataclass
class Alert:
    code: str
    node_id: int | None
    level: str
    message: str
    since_ms: int

    @property
    def key(self) -> tuple[str, int | None]:
        return self.code, self.node_id

    def to_json(self) -> dict[str, Any]:
        return {"code": self.code, "node_id": self.node_id, "level": self.level, "message": self.message, "since_ms": self.since_ms}


class AlertEngine:
    def __init__(self, nodes: NodeManager, settings: Settings) -> None:
        self.nodes = nodes
        self.settings = settings
        self.active: dict[tuple[str, int | None], Alert] = {}
        # When each debounced condition first became true.
        self._pending: dict[tuple[str, int], int] = {}

    def _debounced(self, key: tuple[str, int], cond: bool, now_ms: int) -> bool:
        if not cond:
            self._pending.pop(key, None)
            return False
        start = self._pending.setdefault(key, now_ms)
        return now_ms - start >= self.settings.alert_debounce_s * 1000

    def evaluate(self, now_ms: int, system: dict[str, Any]) -> tuple[list[Alert], list[Alert]]:
        """Re-evaluate everything. Returns (raised, cleared)."""
        found: dict[tuple[str, int | None], tuple[str, str]] = {}

        def add(code: str, node: int | None, level: str, message: str) -> None:
            found[(code, node)] = (level, message)

        # --- the Pi's CAN interface ---
        transport = system.get("transport", {})
        if transport.get("state") in ("down", "opening") and transport.get("error"):
            add("can_down", None, CRITICAL, f"CAN interface down: {transport['error']}")
        iface = system.get("interface")
        if iface:
            if iface.get("can_state") == "BUS-OFF":
                add("can_bus_off", None, CRITICAL, "CAN controller is bus-off")
            elif iface.get("can_state") == "ERROR-PASSIVE":
                add("can_error_passive", None, WARNING, "CAN controller is error-passive")
            for p in iface.get("problems", []):
                if "bus-off" in p or "error-passive" in p:
                    continue
                add("can_config:" + p.split(" ")[0], None, WARNING, p)
        if system.get("rx_dropped_recently"):
            add("rx_dropped", None, WARNING, "Receive queue overflowed: frames were dropped on the Pi")
        if system.get("db_dropped_recently"):
            add("db_dropped", None, WARNING, "Database writes were dropped")

        settings = self.settings
        expected_fw = settings.expected_firmware_tuple()
        past_discovery = now_ms - self.nodes.started_ms >= settings.discovery_window_s * 1000

        for n, node in self.nodes.nodes.items():
            comm = self.nodes.comm_state(node, now_ms)
            label = settings.label(n)
            expected = self.nodes.is_expected(n)
            if comm == "missing" and past_discovery:
                add("node_missing", n, WARNING, f"{label}: expected but never seen")
                continue
            if comm == "absent":
                continue
            if not expected:
                add("unexpected_node", n, WARNING, f"Node {n} is sending telemetry but isn't an expected channel")
            if comm == "lost":
                node.lost = True
                add("node_lost", n, CRITICAL, f"{label}: no telemetry")
                continue  # its last values are stale; don't also alert on them
            if comm == "partial":
                stale = [_CLASS_NAMES[t] for t in self.nodes.live_classes(node) if self.nodes.class_stale(node, t, now_ms)]
                add("node_partial", n, WARNING, f"{label}: {', '.join(stale)} stale")
            if self.nodes.duplicate_suspected(node):
                add("duplicate_id", n, CRITICAL, f"{label}: status frames arrive twice as often as they should; two boards may share node ID {n}")

            if node.status is not None and not self.nodes.class_stale(node, "status", now_ms):
                app = node.status["app_status"]
                for f in APP_FLAGS:
                    if app & f.mask:
                        add("app_" + f.name.lower(), n, CRITICAL if f.bit == 0 else WARNING, f"{label}: {f.label.lower()}")
                for name in [] if self.nodes.sensor_down(node) else diag_faults(node.status["diag"]):
                    level = CRITICAL if name in ("MEMSTAT", "POL") else WARNING
                    add("diag_" + name.lower(), n, level, f"{label}: INA745 {_DIAG_TEXT[name]}")
                fw = self.nodes.firmware(node)
                if expected_fw and fw and fw != expected_fw:
                    add(
                        "firmware_mismatch",
                        n,
                        WARNING,
                        f"{label}: firmware {fw[0]}.{fw[1]}, expected {settings.expected_firmware}",
                    )

            if node.vi is not None and not self.nodes.class_stale(node, "vi", now_ms):
                current_a = node.vi["current_ma"] / 1000
                volts = node.vi["voltage_mv"] / 1000
                if self._debounced(("over_current", n), current_a > settings.current_limit_a, now_ms):
                    add("over_current", n, CRITICAL, f"{label}: charging at {current_a:.2f} A, over the {settings.current_limit_a:g} A limit")
                lo, hi = settings.voltage_min_v, settings.voltage_max_v
                if self._debounced(("voltage_low", n), lo is not None and volts < lo, now_ms):
                    add("voltage_low", n, WARNING, f"{label}: {volts:.2f} V, below {lo:g} V")
                if self._debounced(("voltage_high", n), hi is not None and volts > hi, now_ms):
                    add("voltage_high", n, WARNING, f"{label}: {volts:.2f} V, above {hi:g} V")
            else:
                for code in ("over_current", "voltage_low", "voltage_high"):
                    self._pending.pop((code, n), None)

        raised: list[Alert] = []
        cleared: list[Alert] = []
        for key, (level, message) in found.items():
            cur = self.active.get(key)
            if cur is None:
                a = Alert(key[0], key[1], level, message, now_ms)
                self.active[key] = a
                raised.append(a)
            else:
                cur.message, cur.level = message, level
        for key in list(self.active):
            if key not in found:
                cleared.append(self.active.pop(key))
        return raised, cleared

    def list(self) -> list[dict[str, Any]]:
        order = {CRITICAL: 0, WARNING: 1, INFO: 2}
        return [
            a.to_json()
            for a in sorted(self.active.values(), key=lambda a: (order[a.level], a.node_id if a.node_id is not None else -1, a.since_ms))
        ]
