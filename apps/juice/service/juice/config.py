"""Configuration.

Two layers:

- The install config (a TOML file): which CAN interface to open, where the
  database lives, the web server address. Set once per Pi.
- Operator settings (stored in the database, edited on the Settings and
  Commissioning pages): channel labels, which nodes are expected, alert
  thresholds and stale timeouts. Their starting values can be given in the
  TOML file's [settings] table.
"""

from __future__ import annotations

import tomllib
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from .protocol import NODE_COUNT

DEFAULT_PORT = 8973


@dataclass
class CanConfig:
    # "socketcan" on the Pi; "virtual" talks to the built-in simulator.
    interface: str = "socketcan"
    channel: str = "can0"
    bitrate: int = 500_000
    # The HAT's crystal (12 MHz on current RS485/CAN HAT boards, 8 MHz on
    # older ones). When set, Juice checks the controller clock the driver
    # reports against it.
    expected_oscillator_hz: int | None = None
    reopen_s: float = 2.0
    rx_queue_size: int = 20_000


@dataclass
class HttpConfig:
    host: str = "0.0.0.0"
    port: int = DEFAULT_PORT
    ui_dir: str | None = None  # the built dashboard; defaults to apps/juice/dist


@dataclass
class StorageConfig:
    path: str = "juice.db"
    # Fast telemetry arrives at up to 10 Hz per board; record at most one
    # frame of each class per node per period (0 records every frame).
    record_period_ms: int = 1000
    retention_days: int = 14  # samples and bad frames; commands/events are kept


@dataclass
class ChannelSetting:
    label: str = ""
    expected: bool = True


@dataclass
class Settings:
    channels: dict[int, ChannelSetting] = field(
        default_factory=lambda: {n: ChannelSetting(expected=n < 12) for n in range(NODE_COUNT)}
    )
    current_limit_a: float = 6.0  # the competition charging limit
    voltage_min_v: float | None = None  # off until the team agrees a profile
    voltage_max_v: float | None = None
    alert_debounce_s: float = 3.0  # how long a threshold must hold before alerting
    idle_deadband_ma: int = 100  # |current| below this reads as idle
    fast_stale_periods: float = 5.0  # fast classes go stale after N sample periods
    fast_stale_min_ms: int = 500
    slow_stale_ms: int = 4000  # accumulator/status (1 Hz) stale threshold
    discovery_window_s: float = 5.0
    expected_firmware: str = "1.0"

    def to_json(self) -> dict[str, Any]:
        d = asdict(self)
        d["channels"] = {str(k): asdict(v) for k, v in self.channels.items()}
        return d

    @classmethod
    def from_json(cls, data: dict[str, Any], base: Settings | None = None) -> Settings:
        """Settings from a JSON/TOML dict, over `base` (or the defaults).
        Raises ValueError for bad values."""
        s = cls(**{k: v for k, v in asdict(base or cls()).items() if k != "channels"})
        s.channels = {k: ChannelSetting(**asdict(v)) for k, v in (base or cls()).channels.items()}
        for key, value in data.items():
            if key == "channels":
                if not isinstance(value, dict):
                    raise ValueError("channels must be an object")
                for node_key, ch in value.items():
                    node = int(node_key)
                    if not 0 <= node < NODE_COUNT:
                        raise ValueError(f"node {node} out of range")
                    cur = s.channels.setdefault(node, ChannelSetting(expected=False))
                    if "label" in ch:
                        cur.label = str(ch["label"])[:40].strip()
                    if "expected" in ch:
                        cur.expected = bool(ch["expected"])
            elif key in _NUMBERS:
                lo, hi, optional, typ = _NUMBERS[key]
                if value is None or value == "":
                    if not optional:
                        raise ValueError(f"{key} is required")
                    setattr(s, key, None)
                    continue
                num = typ(value)
                if not lo <= num <= hi:
                    raise ValueError(f"{key} must be between {lo} and {hi}")
                setattr(s, key, num)
            elif key == "expected_firmware":
                text = str(value).strip()
                if text and not _parse_version(text):
                    raise ValueError("expected_firmware must look like 1.0")
                s.expected_firmware = text
            else:
                raise ValueError(f"unknown setting {key}")
        if s.voltage_min_v is not None and s.voltage_max_v is not None and s.voltage_min_v >= s.voltage_max_v:
            raise ValueError("voltage_min_v must be below voltage_max_v")
        return s

    def expected_firmware_tuple(self) -> tuple[int, int] | None:
        return _parse_version(self.expected_firmware)

    def label(self, node: int) -> str:
        ch = self.channels.get(node)
        return ch.label if ch and ch.label else f"Node {node}"

    def expected_nodes(self) -> list[int]:
        return sorted(n for n, ch in self.channels.items() if ch.expected)


# name: (min, max, optional, type)
_NUMBERS: dict[str, tuple[float, float, bool, type]] = {
    "current_limit_a": (0.1, 40.0, False, float),
    "voltage_min_v": (0.0, 30.0, True, float),
    "voltage_max_v": (0.0, 30.0, True, float),
    "alert_debounce_s": (0.0, 600.0, False, float),
    "idle_deadband_ma": (0, 5000, False, int),
    "fast_stale_periods": (2.0, 50.0, False, float),
    "fast_stale_min_ms": (100, 60000, False, int),
    "slow_stale_ms": (1500, 60000, False, int),
    "discovery_window_s": (1.0, 120.0, False, float),
}


def _parse_version(text: str) -> tuple[int, int] | None:
    parts = text.split(".")
    if len(parts) != 2 or not all(p.isdigit() for p in parts):
        return None
    major, minor = int(parts[0]), int(parts[1])
    if major > 255 or minor > 255:
        return None
    return major, minor


@dataclass
class Config:
    can: CanConfig = field(default_factory=CanConfig)
    http: HttpConfig = field(default_factory=HttpConfig)
    storage: StorageConfig = field(default_factory=StorageConfig)
    settings: Settings = field(default_factory=Settings)  # starting operator settings
    simulate: bool = False

    @classmethod
    def load(cls, path: str | Path | None) -> Config:
        cfg = cls()
        if path is None:
            return cfg
        p = Path(path)
        with p.open("rb") as f:
            data = tomllib.load(f)
        for section, target in (("can", cfg.can), ("http", cfg.http), ("storage", cfg.storage)):
            for key, value in data.get(section, {}).items():
                if not hasattr(target, key):
                    raise ValueError(f"unknown setting [{section}] {key}")
                setattr(target, key, value)
        if "settings" in data:
            cfg.settings = Settings.from_json(data["settings"])
        # A relative database path is relative to the config file.
        db = Path(cfg.storage.path)
        if not db.is_absolute():
            cfg.storage.path = str((p.parent / db).resolve())
        return cfg
