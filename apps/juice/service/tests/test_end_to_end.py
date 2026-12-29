"""The whole service against the simulator, over a python-can virtual bus,
through the HTTP API."""

import time

from fastapi.testclient import TestClient

from juice.api import create_app
from juice.config import Config
from juice.service import JuiceService


def wait_for(pred, timeout=8.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        v = pred()
        if v:
            return v
        time.sleep(0.1)
    raise AssertionError("timed out")


def test_simulated_installation(tmp_path):
    cfg = Config()
    cfg.simulate = True
    cfg.can.interface = "virtual"
    cfg.can.channel = f"juice-test-{time.monotonic_ns()}"
    cfg.storage.path = str(tmp_path / "juice.db")
    cfg.storage.record_period_ms = 0
    cfg.settings.discovery_window_s = 1.0
    service = JuiceService(cfg)
    with TestClient(create_app(service, tmp_path / "no-ui")) as client:

        def channels():
            return {c["node_id"]: c for c in client.get("/api/state").json()["channels"]}

        # The boards report one after another, so wait for each one read below.
        ch = wait_for(lambda: (c := channels()) and all(c[n]["status"] for n in (0, 7, 9)) and c[1]["acc"] and c)
        assert ch[0]["comm"] == "online"
        assert ch[0]["firmware"] == "1.0" and not ch[0]["firmware_mismatch"]
        assert ch[0]["direction"] == "charging" and ch[0]["vi"]["current_ma"] > 0
        assert ch[7]["direction"] == "discharging"
        assert ch[9]["sensor_health"] == "fault"
        assert ch[11]["comm"] == "missing"

        # Alerts are re-evaluated every 250 ms, so wait for them rather than
        # reading them in the same instant as the telemetry above.
        def alert_codes():
            return {(a["code"], a["node_id"]) for a in client.get("/api/state").json()["alerts"]}

        wait_for(lambda: {("node_missing", 11), ("app_sensor_fault", 9)} <= alert_codes())
        assert ("node_missing", 9) not in alert_codes()

        # Identify, then confirm by eye.
        r = client.post("/api/nodes/2/identify", json={"duration_ms": 2000, "operator": "test"})
        assert r.status_code == 200, r.text
        cid = r.json()["id"]
        assert client.post(f"/api/commands/{cid}/confirm", json={"seen": True}).json()["outcome"] == "observed"

        # A reset needs the node ID typed; then its effect is observed.
        assert client.post("/api/nodes/1/reset-accumulators", json={"confirm": "2"}).status_code == 400
        r = client.post("/api/nodes/1/reset-accumulators", json={"confirm": "1", "reason": "test"})
        assert r.status_code == 200, r.text
        rid = r.json()["id"]
        wait_for(lambda: client.get("/api/commands").json()[0]["outcome"] == "observed")
        assert [c for c in client.get("/api/commands").json() if c["id"] == rid][0]["outcome"] == "observed"

        # The sample period change shows up in the cadence.
        r = client.post("/api/nodes/4/sample-period", json={"period_ms": 300})
        sid = r.json()["id"]
        wait_for(lambda: [c for c in client.get("/api/commands").json() if c["id"] == sid][0]["outcome"] == "observed")

        # Out-of-range requests never reach the bus.
        assert client.post("/api/nodes/4/sample-period", json={"period_ms": 50}).status_code == 422

        # History and export.
        service.store.flush()
        series = client.get("/api/nodes/0/series", params={"fields": "voltage_mv,current_ma,charge_uah"}).json()["series"]
        assert series["voltage_mv"] and series["charge_uah"]
        csv = client.get("/api/export.csv", params={"nodes": "0"}).text.splitlines()
        assert csv[0].startswith("timestamp_utc,") and len(csv) > 5
        assert csv[1].split(",")[0].endswith("Z")

        events = client.get("/api/events").json()
        assert any(e["code"] == "startup" for e in events)
        assert any(e["code"] == "accumulator_reset_requested" for e in events)

        # Settings round-trip and validation.
        r = client.put("/api/settings", json={"channels": {"0": {"label": "Slot 1"}}, "current_limit_a": 5.5})
        assert r.status_code == 200 and r.json()["channels"]["0"]["label"] == "Slot 1"
        assert client.put("/api/settings", json={"current_limit_a": -2}).status_code == 400
        assert channels()[0]["label"] == "Slot 1"

        # No UI built here: the SPA route explains instead of 404ing.
        assert client.get("/").status_code == 503
