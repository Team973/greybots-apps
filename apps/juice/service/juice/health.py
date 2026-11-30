"""What Linux says about the CAN interface: driver, bitrate, controller
clock, bus state and error counters, from `ip -details -statistics -json
link show <channel>` and /sys. Only meaningful on SocketCAN (the Pi)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

from .config import CanConfig


def probe_interface(cfg: CanConfig) -> dict[str, Any] | None:
    """None when there's nothing to probe (not SocketCAN, or not Linux)."""
    if cfg.interface != "socketcan" or not Path("/sys/class/net").exists():
        return None
    out: dict[str, Any] = {"channel": cfg.channel, "exists": Path(f"/sys/class/net/{cfg.channel}").exists()}
    if not out["exists"]:
        out["problems"] = [f"{cfg.channel} does not exist: is the HAT's overlay loaded? (see deploy/README.md)"]
        return out
    out["driver"] = _driver(cfg.channel)
    out["device"] = _device(cfg.channel)
    ip = shutil.which("ip")
    if ip is None:
        out["problems"] = ["the ip command (iproute2) is not installed"]
        return out
    try:
        res = subprocess.run(
            [ip, "-details", "-statistics", "-json", "link", "show", cfg.channel],
            capture_output=True,
            text=True,
            timeout=3,
        )
        link = json.loads(res.stdout)[0]
    except (subprocess.SubprocessError, ValueError, IndexError, OSError) as e:
        out["problems"] = [f"could not read interface details: {e}"]
        return out
    out.update(parse_link(link))
    out["problems"] = problems(out, cfg)
    return out


def _driver(channel: str) -> str | None:
    p = Path(f"/sys/class/net/{channel}/device/driver")
    try:
        return os.path.basename(os.readlink(p))
    except OSError:
        return None


def _device(channel: str) -> str | None:
    """The SPI device the controller is on, e.g. spi0.0."""
    p = Path(f"/sys/class/net/{channel}/device")
    try:
        return os.path.basename(os.path.realpath(p))
    except OSError:
        return None


def parse_link(link: dict[str, Any]) -> dict[str, Any]:
    info = link.get("linkinfo", {})
    data = info.get("info_data", {})
    xstats = info.get("info_xstats", {})
    timing = data.get("bittiming", {})
    stats = link.get("stats64", link.get("stats", {}))
    rx = stats.get("rx", {})
    tx = stats.get("tx", {})
    berr = data.get("berr_counter", {})
    return {
        "operstate": link.get("operstate"),
        "up": "UP" in link.get("flags", []),
        "kind": info.get("info_kind"),
        "can_state": data.get("state"),  # ERROR-ACTIVE, ERROR-WARNING, ERROR-PASSIVE, BUS-OFF, STOPPED
        "restart_ms": data.get("restart_ms"),
        "bitrate": timing.get("bitrate"),
        "sample_point": timing.get("sample_point"),
        "clock_hz": data.get("clock"),
        "tx_error_counter": berr.get("tx"),
        "rx_error_counter": berr.get("rx"),
        "txqueuelen": link.get("txqlen"),
        "rx_packets": rx.get("packets"),
        "rx_errors": rx.get("errors"),
        "rx_dropped": rx.get("dropped"),
        "rx_over_errors": rx.get("over_errors"),
        "tx_packets": tx.get("packets"),
        "tx_errors": tx.get("errors"),
        "tx_dropped": tx.get("dropped"),
        "bus_errors": xstats.get("bus_error"),
        "error_warning": xstats.get("error_warning"),
        "error_passive": xstats.get("error_passive"),
        "bus_off": xstats.get("bus_off"),
        "restarts": xstats.get("restarts"),
    }


def problems(p: dict[str, Any], cfg: CanConfig) -> list[str]:
    out: list[str] = []
    if p.get("driver") and p["driver"] != "mcp251x":
        out.append(f"driver is {p['driver']}, expected mcp251x for the MCP2515 HAT")
    if not p.get("up"):
        out.append(f"{cfg.channel} is down (bring it up with the juice-can service)")
    if p.get("bitrate") is not None and p["bitrate"] != cfg.bitrate:
        out.append(f"bitrate is {p['bitrate']}, expected {cfg.bitrate}")
    if p.get("can_state") == "BUS-OFF":
        out.append("controller is bus-off")
    elif p.get("can_state") == "ERROR-PASSIVE":
        out.append("controller is error-passive (wiring, termination or bitrate problem?)")
    if p.get("restart_ms") == 0 and p.get("kind") == "can":
        out.append("restart-ms is 0, so the interface won't recover from bus-off by itself")
    # The mcp251x driver reports the controller clock, half the crystal.
    if cfg.expected_oscillator_hz and p.get("clock_hz"):
        osc = p["clock_hz"] * 2
        if osc != cfg.expected_oscillator_hz:
            out.append(
                f"controller clock implies a {osc / 1e6:g} MHz oscillator, config expects "
                f"{cfg.expected_oscillator_hz / 1e6:g} MHz: check the overlay's oscillator= value against the crystal"
            )
    return out
