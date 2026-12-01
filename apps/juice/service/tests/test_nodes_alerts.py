from juice import protocol as p
from juice.alerts import AlertEngine
from juice.config import ChannelSetting, Settings
from juice.nodes import NodeManager

T0 = 1_800_000_000_000


def frame(mtype, node, data):
    return p.decode_frame(p.telemetry_id(mtype, node), data)


def feed(nodes, node, start, end, *, volts=13.0, amps=2.0, status=(0x0001, 0, 1, 0), period=100):
    """Feed a healthy board's traffic from start to end (ms)."""
    t = start
    while t <= end:
        nodes.update(frame("vi", node, p.encode_vi(int(volts * 1000), int(amps * 1000))), t)
        nodes.update(frame("pt", node, p.encode_pt(int(abs(volts * amps) * 1000), 300)), t)
        if (t - start) % 1000 == 0:
            nodes.update(frame("acc", node, p.encode_acc(1000, 2000)), t)
            nodes.update(frame("status", node, p.encode_status(*status)), t)
        t += period


def setup(**settings):
    s = Settings(**settings)
    return s, NodeManager(s, T0), AlertEngine(NodeManager(s, T0), s)


def test_missing_only_after_discovery_window():
    s = Settings(discovery_window_s=5)
    nodes = NodeManager(s, T0)
    alerts = AlertEngine(nodes, s)
    raised, _ = alerts.evaluate(T0 + 1000, {})
    assert not any(a.code == "node_missing" for a in raised)
    raised, _ = alerts.evaluate(T0 + 6000, {})
    assert sum(a.code == "node_missing" for a in raised) == 12


def test_online_partial_lost_are_distinct():
    s = Settings()
    nodes = NodeManager(s, T0)
    feed(nodes, 0, T0, T0 + 3000)
    n = nodes.nodes[0]
    assert nodes.comm_state(n, T0 + 3050) == "online"
    # Fast telemetry keeps coming, slow stops: partial.
    t = T0 + 3100
    while t < T0 + 9000:
        nodes.update(frame("vi", 0, p.encode_vi(13000, 2000)), t)
        nodes.update(frame("pt", 0, p.encode_pt(26000, 300)), t)
        t += 100
    assert nodes.comm_state(n, T0 + 9000) == "partial"
    assert nodes.comm_state(n, T0 + 30000) == "lost"
    # Last values are kept, not zeroed.
    assert n.vi == {"voltage_mv": 13000, "current_ma": 2000}


def test_unexpected_node_and_absent():
    s = Settings()
    nodes = NodeManager(s, T0)
    assert nodes.comm_state(nodes.nodes[14], T0) == "absent"
    feed(nodes, 14, T0, T0 + 2000)
    alerts = AlertEngine(nodes, s)
    raised, _ = alerts.evaluate(T0 + 2050, {})
    assert any(a.code == "unexpected_node" and a.node_id == 14 for a in raised)


def test_direction_positive_is_charging():
    s = Settings(idle_deadband_ma=100)
    nodes = NodeManager(s, T0)
    nodes.update(frame("vi", 1, p.encode_vi(13000, 2500)), T0)
    assert nodes.direction(nodes.nodes[1]) == "charging"
    nodes.update(frame("vi", 1, p.encode_vi(13000, -2500)), T0)
    assert nodes.direction(nodes.nodes[1]) == "discharging"
    nodes.update(frame("vi", 1, p.encode_vi(13000, 50)), T0)
    assert nodes.direction(nodes.nodes[1]) == "idle"


def test_over_current_is_debounced():
    s = Settings(current_limit_a=6.0, alert_debounce_s=2.0)
    nodes = NodeManager(s, T0)
    alerts = AlertEngine(nodes, s)
    feed(nodes, 2, T0, T0 + 1000, amps=6.4)
    raised, _ = alerts.evaluate(T0 + 1000, {})
    assert not any(a.code == "over_current" for a in raised)
    feed(nodes, 2, T0 + 1100, T0 + 3200, amps=6.4)
    raised, _ = alerts.evaluate(T0 + 3200, {})
    assert any(a.code == "over_current" and a.node_id == 2 for a in raised)
    feed(nodes, 2, T0 + 3300, T0 + 4000, amps=5.0)
    _, cleared = alerts.evaluate(T0 + 4000, {})
    assert any(a.code == "over_current" for a in cleared)


def test_status_faults_and_firmware():
    s = Settings(expected_firmware="1.0")
    nodes = NodeManager(s, T0)
    alerts = AlertEngine(nodes, s)
    feed(nodes, 4, T0, T0 + 1000, status=(0x0000, p.APP_DIAGNOSTIC | p.APP_CAN_TX_FAULT, 1, 1))
    raised, _ = alerts.evaluate(T0 + 1000, {})
    codes = {a.code for a in raised if a.node_id == 4}
    assert {"app_diagnostic", "app_can_tx_fault", "diag_memstat", "firmware_mismatch"} <= codes
    snap = nodes.snapshot(nodes.nodes[4], T0 + 1000)
    assert snap["sensor_health"] == "fault"
    assert snap["firmware"] == "1.1" and snap["firmware_mismatch"]


def test_cnvrf_alone_is_healthy():
    s = Settings()
    nodes = NodeManager(s, T0)
    feed(nodes, 5, T0, T0 + 1000, status=(0x0003, 0, 1, 0))
    assert nodes.snapshot(nodes.nodes[5], T0 + 1000)["sensor_health"] == "ok"


def test_duplicate_id_from_status_cadence():
    s = Settings()
    nodes = NodeManager(s, T0)
    # Two boards on node 6: status every ~500 ms.
    for i in range(12):
        nodes.update(frame("status", 6, p.encode_status(1, 0, 1, 0)), T0 + i * 500)
    assert nodes.duplicate_suspected(nodes.nodes[6])
    nodes2 = NodeManager(s, T0)
    for i in range(12):
        nodes2.update(frame("status", 6, p.encode_status(1, 0, 1, 0)), T0 + i * 1000)
    assert not nodes2.duplicate_suspected(nodes2.nodes[6])


def test_stale_threshold_follows_sample_period():
    s = Settings(fast_stale_periods=5, fast_stale_min_ms=500)
    nodes = NodeManager(s, T0)
    n = nodes.nodes[0]
    assert nodes.stale_after_ms(n, "vi") == 500
    nodes.note_sample_period(0, 2000, T0)
    assert nodes.stale_after_ms(n, "vi") == 10000
    assert nodes.stale_after_ms(n, "status") == s.slow_stale_ms


def test_settings_validation():
    s = Settings.from_json({"current_limit_a": 5.5, "channels": {"3": {"label": "Slot 4"}}})
    assert s.current_limit_a == 5.5 and s.label(3) == "Slot 4" and s.label(2) == "Node 2"
    for bad in ({"current_limit_a": -1}, {"expected_firmware": "one"}, {"nope": 1}, {"voltage_min_v": 15, "voltage_max_v": 12}):
        try:
            Settings.from_json(bad)
        except ValueError:
            continue
        raise AssertionError(f"accepted {bad}")
    assert Settings.from_json({"voltage_min_v": None}).voltage_min_v is None
    assert isinstance(Settings().channels[0], ChannelSetting)


def test_sensor_fault_judged_by_status_only():
    s = Settings()
    nodes = NodeManager(s, T0)
    alerts = AlertEngine(nodes, s)
    for i in range(6):
        nodes.update(frame("status", 9, p.encode_status(0x0000, p.APP_SENSOR_FAULT, 1, 0)), T0 + i * 1000)
    n = nodes.nodes[9]
    assert nodes.comm_state(n, T0 + 5100) == "online"
    raised, _ = alerts.evaluate(T0 + 5100, {})
    codes = {a.code for a in raised if a.node_id == 9}
    assert "app_sensor_fault" in codes
    assert "node_partial" not in codes and "diag_memstat" not in codes
    assert nodes.sensor_faults(n) == ["SENSOR_FAULT"]
