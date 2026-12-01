"""Per-node state: the latest values, when each message class was last seen,
cadence, and the node's communication and sensor health (kept separate, as
the spec asks)."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from statistics import median
from typing import Any

from .config import Settings
from .protocol import (
    APP_FLAGS,
    APP_SENSOR_FAULT,
    DIAG_FLAGS,
    MSG_TYPES,
    NODE_COUNT,
    SAMPLE_PERIOD_DEFAULT_MS,
    SLOW_PERIOD_MS,
    Decoded,
    MsgType,
    app_faults,
    decode_flags,
    diag_faults,
)

CADENCE_WINDOW = 30  # intervals kept per class for the observed cadence


@dataclass
class ClassState:
    last_ms: int | None = None
    count: int = 0
    times: deque[int] = field(default_factory=lambda: deque(maxlen=CADENCE_WINDOW + 1))

    def observe(self, ts_ms: int) -> None:
        self.last_ms = ts_ms
        self.count += 1
        self.times.append(ts_ms)

    def interval_ms(self, since_ms: int | None = None) -> float | None:
        """Median interval between frames, optionally only frames at or
        after `since_ms`. None until there are enough frames to tell."""
        times = [t for t in self.times if since_ms is None or t >= since_ms]
        if len(times) < 4:
            return None
        gaps = [b - a for a, b in zip(times, times[1:])]
        return float(median(gaps))


@dataclass
class NodeState:
    node_id: int
    first_seen_ms: int | None = None
    classes: dict[str, ClassState] = field(default_factory=lambda: {t: ClassState() for t in MSG_TYPES})
    vi: dict[str, int] | None = None
    pt: dict[str, int] | None = None
    acc: dict[str, int] | None = None
    status: dict[str, int] | None = None
    quality: set[str] = field(default_factory=set)  # oddities seen in this node's frames
    requested_period_ms: int | None = None  # what this Pi last asked for
    requested_period_ms_at: int | None = None
    last_command: dict[str, Any] | None = None
    lost: bool = False  # all classes went stale after the node had been seen


class NodeManager:
    def __init__(self, settings: Settings, started_ms: int) -> None:
        self.settings = settings
        self.started_ms = started_ms
        self.nodes = {n: NodeState(n) for n in range(NODE_COUNT)}

    # --- updates -----------------------------------------------------------

    def update(self, d: Decoded, ts_ms: int) -> list[tuple[str, int, dict]]:
        """Apply a telemetry frame. Returns events to log, as (code, node,
        detail): "first_seen", "back" (after being lost), "status_changed"."""
        assert d.kind == "telemetry" and d.node_id is not None and d.msg_type is not None
        node = self.nodes[d.node_id]
        events: list[tuple[str, int, dict]] = []
        if node.first_seen_ms is None:
            node.first_seen_ms = ts_ms
            events.append(("first_seen", d.node_id, {}))
        elif node.lost:
            events.append(("back", d.node_id, {}))
        node.lost = False
        node.classes[d.msg_type].observe(ts_ms)
        node.quality.update(d.quality)
        if d.msg_type == "status":
            prev = node.status
            if prev is None or any(prev[k] != d.values[k] for k in ("diag", "app_status", "fw_major", "fw_minor")):
                events.append(("status_changed", d.node_id, {"before": prev, "after": dict(d.values)}))
        setattr(node, d.msg_type, dict(d.values))
        return events

    def note_sample_period(self, node_id: int, period_ms: int, ts_ms: int) -> None:
        node = self.nodes[node_id]
        node.requested_period_ms = period_ms
        node.requested_period_ms_at = ts_ms

    # --- derived state -----------------------------------------------------

    def fast_period_ms(self, node: NodeState) -> int:
        """The sample period to judge fast telemetry by: the one this Pi
        asked for, or the firmware default (the board may have been set to
        something else before this Pi started, which the cadence shows)."""
        return node.requested_period_ms or SAMPLE_PERIOD_DEFAULT_MS

    def stale_after_ms(self, node: NodeState, mtype: MsgType) -> float:
        if mtype in ("vi", "pt"):
            period = self.fast_period_ms(node)
            observed = node.classes[mtype].interval_ms()
            if observed is not None:
                period = max(period, observed)
            return max(self.settings.fast_stale_min_ms, period * self.settings.fast_stale_periods)
        return self.settings.slow_stale_ms

    def class_stale(self, node: NodeState, mtype: MsgType, now_ms: int) -> bool:
        last = node.classes[mtype].last_ms
        if last is None:
            return True
        return now_ms - last > self.stale_after_ms(node, mtype)

    def comm_state(self, node: NodeState, now_ms: int) -> str:
        """online: every class is fresh. partial: seen, but some class is
        stale or never arrived. lost: seen before, now everything is stale.
        missing: expected but never seen. absent: never seen, not expected."""
        expected = self.is_expected(node.node_id)
        if node.first_seen_ms is None:
            return "missing" if expected else "absent"
        stale = [self.class_stale(node, t, now_ms) for t in self.live_classes(node)]
        if all(stale):
            return "lost"
        if any(stale):
            # Right after first contact the 1 Hz classes haven't had a chance.
            if now_ms - node.first_seen_ms < self.settings.slow_stale_ms and not all(
                node.classes[t].last_ms is not None for t in MSG_TYPES
            ):
                return "online"
            return "partial"
        return "online"

    def sensor_down(self, node: NodeState) -> bool:
        return node.status is not None and bool(node.status["app_status"] & APP_SENSOR_FAULT)

    def live_classes(self, node: NodeState) -> tuple[MsgType, ...]:
        """The message classes a node should be sending now. With
        SENSOR_FAULT set the board has no valid measurements, so only its
        status frames count for communication health."""
        return ("status",) if self.sensor_down(node) else MSG_TYPES

    def is_expected(self, node_id: int) -> bool:
        ch = self.settings.channels.get(node_id)
        return bool(ch and ch.expected)

    def direction(self, node: NodeState) -> str | None:
        """Positive current is charging, negative is discharging."""
        if node.vi is None:
            return None
        current = node.vi["current_ma"]
        if current > self.settings.idle_deadband_ma:
            return "charging"
        if current < -self.settings.idle_deadband_ma:
            return "discharging"
        return "idle"

    def sensor_faults(self, node: NodeState) -> list[str]:
        if node.status is None:
            return []
        faults = app_faults(node.status["app_status"])
        # With the sensor down, its diagnostic word wasn't read: don't
        # report what it happens to contain.
        if not self.sensor_down(node):
            faults += [f"INA745 {name}" for name in diag_faults(node.status["diag"])]
        return faults

    def duplicate_suspected(self, node: NodeState) -> bool:
        """Two boards with the same ID send the same IDs, so the 1 Hz status
        frames arrive about twice as often. That cadence is fixed by the
        firmware, which makes it the reliable tell."""
        interval = node.classes["status"].interval_ms()
        return interval is not None and interval < SLOW_PERIOD_MS * 0.65

    def firmware(self, node: NodeState) -> tuple[int, int] | None:
        if node.status is None:
            return None
        return node.status["fw_major"], node.status["fw_minor"]

    def snapshot(self, node: NodeState, now_ms: int) -> dict[str, Any]:
        classes = {}
        for t in MSG_TYPES:
            c = node.classes[t]
            classes[t] = {
                "last_ms": c.last_ms,
                "age_ms": None if c.last_ms is None else now_ms - c.last_ms,
                "stale": self.class_stale(node, t, now_ms),
                "count": c.count,
                "stale_after_ms": round(self.stale_after_ms(node, t)),
            }
        status = None
        if node.status is not None:
            s = node.status
            status = {
                **s,
                "diag_flags": decode_flags(s["diag"], DIAG_FLAGS),
                "app_flags": decode_flags(s["app_status"], APP_FLAGS),
                "unknown_app_bits": s["app_status"] & 0xF0,
            }
        fw = self.firmware(node)
        expected_fw = self.settings.expected_firmware_tuple()
        faults = self.sensor_faults(node)
        observed = node.classes["vi"].interval_ms(node.requested_period_ms_at)
        return {
            "node_id": node.node_id,
            "label": self.settings.label(node.node_id),
            "custom_label": self.settings.channels.get(node.node_id, None) is not None
            and bool(self.settings.channels[node.node_id].label),
            "expected": self.is_expected(node.node_id),
            "first_seen_ms": node.first_seen_ms,
            "comm": self.comm_state(node, now_ms),
            "classes": classes,
            "vi": node.vi,
            "pt": node.pt,
            "acc": node.acc,
            "status": status,
            "firmware": None if fw is None else f"{fw[0]}.{fw[1]}",
            "firmware_mismatch": bool(fw and expected_fw and fw != expected_fw),
            "direction": self.direction(node),
            "sensor_health": "unknown" if node.status is None else ("fault" if faults else "ok"),
            "sensor_down": self.sensor_down(node),
            "faults": faults,
            "requested_period_ms": node.requested_period_ms,
            "observed_period_ms": None if observed is None else round(observed),
            "observed_status_period_ms": _round(node.classes["status"].interval_ms()),
            "duplicate_suspected": self.duplicate_suspected(node),
            "quality": sorted(node.quality),
            "last_command": node.last_command,
        }


def _round(v: float | None) -> int | None:
    return None if v is None else round(v)
