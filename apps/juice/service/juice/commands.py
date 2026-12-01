"""Commands to the boards: identify, set sample period, reset accumulators.

The protocol has no acknowledgment, so a command is never reported as
"succeeded" because the frame went out. Each one is logged before it's sent,
then followed until its effect is (or isn't) observed:

- identify: awaiting a visual check of the LED; the operator can confirm it.
- set_sample_period: the observed voltage/current cadence matches.
- reset_accumulators: the accumulator frames that follow show a reset, and
  RESET_FAULT isn't set.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any, Callable

from . import protocol as p
from .nodes import NodeManager
from .store import Store
from .transport import CanTransport, now_ms

PER_NODE_MIN_INTERVAL_S = 0.5  # the board's command queue holds only 4
RESET_MIN_INTERVAL_S = 5.0
GLOBAL_MAX_PER_S = 5


class CommandRejected(Exception):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


@dataclass
class Tracked:
    id: int
    node_id: int
    name: str
    param: int
    sent_ms: int
    deadline_ms: int
    before: dict[str, Any] = field(default_factory=dict)


class CommandService:
    def __init__(
        self,
        transport: CanTransport,
        store: Store,
        nodes: NodeManager,
        on_change: Callable[[], None] | None = None,
    ) -> None:
        self.transport = transport
        self.store = store
        self.nodes = nodes
        self.on_change = on_change
        self._last_by_node: dict[int, float] = {}
        self._last_reset_by_node: dict[int, float] = {}
        self._recent: list[float] = []
        self.tracking: dict[int, Tracked] = {}

    def _rate_limit(self, node_id: int, is_reset: bool) -> None:
        t = time.monotonic()
        self._recent = [x for x in self._recent if t - x < 1.0]
        if len(self._recent) >= GLOBAL_MAX_PER_S:
            raise CommandRejected("Too many commands; wait a moment", 429)
        last = self._last_by_node.get(node_id)
        if last is not None and t - last < PER_NODE_MIN_INTERVAL_S:
            raise CommandRejected("A command was just sent to this node; wait a moment", 429)
        if is_reset:
            last_reset = self._last_reset_by_node.get(node_id)
            if last_reset is not None and t - last_reset < RESET_MIN_INTERVAL_S:
                raise CommandRejected("This node's accumulators were just reset; wait a few seconds", 429)

    def _send(self, node_id: int, opcode: int, param: int, can_id: int, data: bytes, operator: str | None, reason: str | None, before: dict[str, Any], window_ms: int) -> dict:
        is_reset = opcode == p.OP_RESET_ACCUMULATORS
        self._rate_limit(node_id, is_reset)
        ts = now_ms()
        name = p.OPCODE_NAMES[opcode]
        operator = (operator or "").strip()[:60] or None
        reason = (reason or "").strip()[:200] or None
        cid = self.store.insert_command(ts, node_id, opcode, name, param, can_id, data, operator, reason)
        t = time.monotonic()
        self._recent.append(t)
        self._last_by_node[node_id] = t
        if is_reset:
            self._last_reset_by_node[node_id] = t
        err = self.transport.send(can_id, data)
        if err is not None:
            self.store.update_command(cid, send_ok=0, send_error=err, outcome="send_failed", outcome_ts_ms=now_ms())
            self.store.add_event(ts, "warning", "command_send_failed", node_id, f"{name} to node {node_id} failed to send: {err}")
            self._remember(node_id, cid, name, param, ts, "send_failed", err)
            raise CommandRejected(f"Could not send: {err}", 503)
        outcome = "awaiting_visual" if opcode == p.OP_IDENTIFY else "awaiting"
        self.store.update_command(cid, send_ok=1, outcome=outcome)
        self.tracking[cid] = Tracked(cid, node_id, name, param, ts, ts + window_ms, before)
        self._remember(node_id, cid, name, param, ts, outcome, None)
        return self.store.get_command(cid) or {}

    def _remember(self, node_id: int, cid: int, name: str, param: int, ts: int, outcome: str, detail: str | None) -> None:
        self.nodes.nodes[node_id].last_command = {
            "id": cid,
            "name": name,
            "param": param,
            "sent_ms": ts,
            "outcome": outcome,
            "detail": detail,
        }
        if self.on_change:
            self.on_change()

    # --- the three commands -------------------------------------------------

    def identify(self, node_id: int, duration_ms: int, operator: str | None = None) -> dict:
        try:
            can_id, data = p.encode_identify(node_id, duration_ms)
        except p.CommandError as e:
            raise CommandRejected(str(e)) from e
        effective = duration_ms or p.IDENTIFY_DEFAULT_MS
        return self._send(node_id, p.OP_IDENTIFY, duration_ms, can_id, data, operator, None, {}, effective + 1000)

    def set_sample_period(self, node_id: int, period_ms: int, operator: str | None = None) -> dict:
        try:
            can_id, data = p.encode_sample_period(node_id, period_ms)
        except p.CommandError as e:
            raise CommandRejected(str(e)) from e
        result = self._send(node_id, p.OP_SET_SAMPLE_PERIOD, period_ms, can_id, data, operator, None, {}, period_ms * 8 + 3000)
        self.nodes.note_sample_period(node_id, period_ms, now_ms())
        return result

    def reset_accumulators(self, node_id: int, confirm: str, operator: str | None, reason: str | None) -> dict:
        """`confirm` must be the node ID, typed by the operator, so a reset is
        always deliberate and aimed at the right board."""
        if str(confirm).strip() != str(node_id):
            raise CommandRejected("Type the node ID to confirm the reset")
        try:
            can_id, data = p.encode_reset(node_id)
        except p.CommandError as e:
            raise CommandRejected(str(e)) from e
        node = self.nodes.nodes[node_id]
        before = {"acc": dict(node.acc) if node.acc else None, "acc_count": node.classes["acc"].count}
        ts = now_ms()
        label = self.nodes.settings.label(node_id)
        self.store.add_event(
            ts,
            "info",
            "accumulator_reset_requested",
            node_id,
            f"{label}: accumulator reset requested" + (f" by {operator.strip()}" if operator and operator.strip() else ""),
            {"reason": reason, "before": before["acc"]},
        )
        return self._send(node_id, p.OP_RESET_ACCUMULATORS, 0, can_id, data, operator, reason, before, 6000)

    def confirm_visual(self, command_id: int, seen: bool, operator: str | None = None) -> dict:
        cmd = self.store.get_command(command_id)
        if cmd is None:
            raise CommandRejected("No such command", 404)
        if cmd["name"] != "identify":
            raise CommandRejected("Only identify commands are confirmed by eye")
        outcome = "observed" if seen else "not_observed"
        who = (operator or "").strip()
        detail = ("LED seen blinking" if seen else "LED not seen") + (f" ({who})" if who else "")
        self.store.update_command(command_id, outcome=outcome, outcome_ts_ms=now_ms(), outcome_detail=detail)
        self.tracking.pop(command_id, None)
        node = self.nodes.nodes[cmd["node_id"]]
        if node.last_command and node.last_command["id"] == command_id:
            node.last_command["outcome"] = outcome
            node.last_command["detail"] = detail
        if self.on_change:
            self.on_change()
        return self.store.get_command(command_id) or {}

    # --- following outcomes ---------------------------------------------------

    def check(self, now: int) -> None:
        """Called periodically: decide outcomes of commands being followed."""
        for cid, t in list(self.tracking.items()):
            outcome, detail = self._evaluate(t, now)
            if outcome is None:
                continue
            self.store.update_command(cid, outcome=outcome, outcome_ts_ms=now, outcome_detail=detail)
            del self.tracking[cid]
            node = self.nodes.nodes[t.node_id]
            if node.last_command and node.last_command["id"] == cid:
                node.last_command["outcome"] = outcome
                node.last_command["detail"] = detail
            if t.name == "reset_accumulators":
                level = "info" if outcome == "observed" else "warning"
                self.store.add_event(now, level, "accumulator_reset_" + outcome, t.node_id, f"{self.nodes.settings.label(t.node_id)}: {detail}")
            if self.on_change:
                self.on_change()

    def _evaluate(self, t: Tracked, now: int) -> tuple[str | None, str | None]:
        node = self.nodes.nodes[t.node_id]
        if t.name == "identify":
            if now > t.deadline_ms:
                return "unconfirmed", "Identify finished; nobody confirmed seeing the LED"
            return None, None

        if t.name == "set_sample_period":
            # Frames from at least half a period after sending.
            observed = node.classes["vi"].interval_ms(t.sent_ms + t.param // 2)
            if observed is not None and abs(observed - t.param) <= max(30, t.param * 0.25):
                return "observed", f"Telemetry now every {observed:.0f} ms"
            if now > t.deadline_ms:
                seen = "no new frames" if observed is None else f"telemetry every {observed:.0f} ms"
                return "not_observed", f"Asked for {t.param} ms, saw {seen}"
            return None, None

        # reset_accumulators
        status = node.status
        status_fresh = node.classes["status"].last_ms is not None and node.classes["status"].last_ms > t.sent_ms + 200
        if status is not None and status_fresh and status["app_status"] & p.APP_RESET_FAULT:
            return "reset_fault", "The board reports RESET_FAULT: the reset failed or didn't finish"
        acc_time = node.classes["acc"].last_ms
        if node.acc is not None and acc_time is not None and acc_time > t.sent_ms + 200:
            before = t.before.get("acc")
            elapsed_h = (acc_time - t.sent_ms) / 3_600_000
            # The most energy a channel could add since the reset, with margin.
            bound_mwh = 30 * 1000 * 20 * elapsed_h + 5
            energy = node.acc["energy_mwh"]
            if energy <= bound_mwh and (before is None or before["energy_mwh"] > energy or before["energy_mwh"] <= bound_mwh):
                return "observed", f"Accumulators reset: energy now {energy} mWh, charge {node.acc['charge_uah']} µAh"
            if now > t.deadline_ms:
                return "not_observed", f"Accumulators didn't reset: energy still {energy} mWh"
            return None, None
        if now > t.deadline_ms:
            return "not_observed", "No accumulator telemetry after the reset command"
        return None, None
