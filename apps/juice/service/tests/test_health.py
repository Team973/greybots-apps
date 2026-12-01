from juice.config import CanConfig
from juice.health import parse_link, problems

# Shape of `ip -details -statistics -json link show can0` on an MCP2515 HAT
# with a 12 MHz crystal at 500 kbit/s.
LINK = {
    "ifname": "can0",
    "flags": ["NOARP", "UP", "LOWER_UP", "ECHO"],
    "operstate": "UP",
    "txqlen": 1000,
    "linkinfo": {
        "info_kind": "can",
        "info_data": {
            "state": "ERROR-ACTIVE",
            "berr_counter": {"tx": 0, "rx": 0},
            "restart_ms": 100,
            "bittiming": {"bitrate": 500000, "sample_point": "0.875"},
            "clock": 6000000,
        },
        "info_xstats": {"restarts": 0, "bus_error": 0, "error_warning": 0, "error_passive": 0, "bus_off": 0},
    },
    "stats64": {"rx": {"packets": 1000, "errors": 0, "dropped": 0, "over_errors": 0}, "tx": {"packets": 3, "errors": 0, "dropped": 0}},
}


def test_healthy_interface_has_no_problems():
    p = parse_link(LINK) | {"driver": "mcp251x"}
    assert p["bitrate"] == 500000 and p["clock_hz"] == 6000000 and p["up"]
    assert problems(p, CanConfig(expected_oscillator_hz=12_000_000)) == []


def test_wrong_bitrate_oscillator_and_bus_off():
    link = {**LINK, "flags": ["NOARP"]}
    link["linkinfo"] = {**LINK["linkinfo"], "info_data": {**LINK["linkinfo"]["info_data"], "state": "BUS-OFF", "restart_ms": 0, "bittiming": {"bitrate": 250000}}}
    p = parse_link(link) | {"driver": "gs_usb"}
    text = " | ".join(problems(p, CanConfig(expected_oscillator_hz=8_000_000)))
    for needle in ("mcp251x", "is down", "bitrate is 250000", "bus-off", "restart-ms is 0", "12 MHz oscillator"):
        assert needle in text, needle
