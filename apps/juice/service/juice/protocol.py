"""The monitor boards' CAN protocol (docs/spec.md section 3): pure decode and
encode functions, with no I/O, so they can be tested without hardware.

Every application frame is a Classic CAN data frame with a standard 11-bit
identifier and an 8-byte payload, little-endian.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

# CAN identifier bases; the node ID (0-15) is added to each.
CMD_BASE = 0x100
VI_BASE = 0x200  # voltage / current
PT_BASE = 0x220  # power / temperature
ACC_BASE = 0x240  # charge / energy accumulators
STATUS_BASE = 0x260  # status / diagnostics

NODE_COUNT = 16  # IDs the firmware and ID allocation support (0-15)

MsgType = Literal["vi", "pt", "acc", "status"]
MSG_TYPES: tuple[MsgType, ...] = ("vi", "pt", "acc", "status")
_BASES: dict[int, MsgType] = {VI_BASE: "vi", PT_BASE: "pt", ACC_BASE: "acc", STATUS_BASE: "status"}
BASE_OF: dict[MsgType, int] = {v: k for k, v in _BASES.items()}

# Fast classes follow the sample period; slow ones are fixed at about 1 s.
FAST_TYPES: tuple[MsgType, ...] = ("vi", "pt")
SLOW_TYPES: tuple[MsgType, ...] = ("acc", "status")
SLOW_PERIOD_MS = 1000

# Commands (section 3.5).
SIGNATURE = b"973!"  # 39 37 33 21
OP_RESET_ACCUMULATORS = 0x01
OP_IDENTIFY = 0x02
OP_SET_SAMPLE_PERIOD = 0x03
OPCODE_NAMES = {
    OP_RESET_ACCUMULATORS: "reset_accumulators",
    OP_IDENTIFY: "identify",
    OP_SET_SAMPLE_PERIOD: "set_sample_period",
}
IDENTIFY_DEFAULT_MS = 5000  # what the firmware uses for a duration of 0
IDENTIFY_MAX_MS = 30000
SAMPLE_PERIOD_MIN_MS = 100
SAMPLE_PERIOD_MAX_MS = 10000
SAMPLE_PERIOD_DEFAULT_MS = 100


@dataclass(frozen=True)
class Flag:
    bit: int
    name: str
    label: str
    description: str
    fault: bool  # True if this bit being set is a fault

    @property
    def mask(self) -> int:
        return 1 << self.bit


# INA745 DIAG_ALRT bits (section 3.4). MEMSTAT is the odd one: 1 is healthy,
# 0 is a trim-memory checksum error, so it is handled on its own.
DIAG_FLAGS: tuple[Flag, ...] = (
    Flag(11, "ENERGYOF", "Energy overflow", "Energy accumulator overflow", True),
    Flag(10, "CHARGEOF", "Charge overflow", "Charge accumulator overflow", True),
    Flag(9, "MATHOF", "Math overflow", "Math/measurement overflow", True),
    Flag(7, "TMPOL", "Temperature over limit", "Sensor temperature over-limit indication", True),
    Flag(6, "CURRENTOL", "Current over limit", "Current over-limit indication", True),
    Flag(5, "CURRENTUL", "Current under limit", "Current under-limit indication", True),
    Flag(4, "BUSOL", "Voltage over limit", "Bus voltage over-limit indication", True),
    Flag(3, "BUSUL", "Voltage under limit", "Bus voltage under-limit indication", True),
    Flag(2, "POL", "Polarity", "Polarity indication", True),
    Flag(1, "CNVRF", "Conversion ready", "Conversion-ready flag; not a fault", False),
    Flag(0, "MEMSTAT", "Trim memory OK", "Trim-memory status: 1 is healthy, 0 is a checksum error", False),
)
DIAG_FAULT_MASK = sum(f.mask for f in DIAG_FLAGS if f.fault)  # == firmware INA745_DIAG_FAULT_MASK
MEMSTAT_MASK = 0x0001
DIAG_KNOWN_MASK = sum(f.mask for f in DIAG_FLAGS)

# Application status bits, confirmed for firmware 1.0.
APP_FLAGS: tuple[Flag, ...] = (
    Flag(0, "SENSOR_FAULT", "Sensor fault", "Sensor unavailable, or a sensor read/diagnostic fault is active", True),
    Flag(1, "DIAGNOSTIC", "Diagnostic fault", "An INA745 diagnostic fault is present", True),
    Flag(2, "CAN_TX_FAULT", "CAN transmit fault", "A telemetry frame could not be queued for CAN transmission", True),
    Flag(3, "RESET_FAULT", "Reset fault", "An accumulator reset command failed or could not be completed", True),
)
APP_KNOWN_MASK = sum(f.mask for f in APP_FLAGS)
APP_SENSOR_FAULT = 0x01
APP_DIAGNOSTIC = 0x02
APP_CAN_TX_FAULT = 0x04
APP_RESET_FAULT = 0x08


@dataclass
class Decoded:
    """The result of decoding one received frame.

    kind is "telemetry" for a valid board frame, "command" for a command
    frame seen on the bus (sent by something other than this Pi), "unknown"
    for an ID outside the protocol, and "malformed" for a frame in a protocol
    range that breaks the framing rules.
    """

    kind: Literal["telemetry", "command", "unknown", "malformed"]
    can_id: int
    data: bytes
    node_id: int | None = None
    msg_type: MsgType | None = None
    values: dict[str, int] = field(default_factory=dict)
    quality: list[str] = field(default_factory=list)  # non-fatal oddities
    reason: str | None = None  # why a frame is malformed/unknown


def _u16(d: bytes, i: int) -> int:
    return int.from_bytes(d[i : i + 2], "little", signed=False)


def _i16(d: bytes, i: int) -> int:
    return int.from_bytes(d[i : i + 2], "little", signed=True)


def _u32(d: bytes, i: int) -> int:
    return int.from_bytes(d[i : i + 4], "little", signed=False)


def _i32(d: bytes, i: int) -> int:
    return int.from_bytes(d[i : i + 4], "little", signed=True)


def classify_id(can_id: int) -> tuple[str, int | None, MsgType | None]:
    """Map a standard ID to ("telemetry", node, type), ("command", node, None)
    or ("unknown", None, None)."""
    if CMD_BASE <= can_id < CMD_BASE + NODE_COUNT:
        return "command", can_id - CMD_BASE, None
    for base, mtype in _BASES.items():
        if base <= can_id < base + NODE_COUNT:
            return "telemetry", can_id - base, mtype
    return "unknown", None, None


def decode_frame(
    can_id: int,
    data: bytes,
    *,
    is_extended: bool = False,
    is_remote: bool = False,
    is_fd: bool = False,
) -> Decoded:
    data = bytes(data)
    if is_extended:
        return Decoded("unknown", can_id, data, reason="extended (29-bit) identifier")
    kind, node, mtype = classify_id(can_id)
    if kind == "unknown":
        return Decoded("unknown", can_id, data, reason="identifier outside the protocol")
    if is_remote:
        return Decoded("malformed", can_id, data, node_id=node, msg_type=mtype, reason="remote frame")
    if is_fd:
        return Decoded("malformed", can_id, data, node_id=node, msg_type=mtype, reason="CAN FD frame")
    if len(data) != 8:
        return Decoded("malformed", can_id, data, node_id=node, msg_type=mtype, reason=f"DLC {len(data)}, expected 8")

    if kind == "command":
        out = Decoded("command", can_id, data, node_id=node)
        out.values = {"opcode": data[0], "param": _u16(data, 1)}
        if data[4:8] != SIGNATURE:
            out.quality.append("bad_signature")
        return out

    out = Decoded("telemetry", can_id, data, node_id=node, msg_type=mtype)
    if mtype == "vi":
        out.values = {"voltage_mv": _u16(data, 0), "current_ma": _i16(data, 2)}
        reserved = data[4:8]
    elif mtype == "pt":
        out.values = {"power_mw": _u32(data, 0), "temp_dc": _i16(data, 4)}
        reserved = data[6:8]
    elif mtype == "acc":
        out.values = {"charge_uah": _i32(data, 0), "energy_mwh": _u32(data, 4)}
        reserved = b""
    else:
        out.values = {
            "diag": _u16(data, 0),
            "app_status": data[2],
            "fw_major": data[3],
            "fw_minor": data[4],
        }
        reserved = data[5:8]
        if out.values["app_status"] & ~APP_KNOWN_MASK & 0xFF:
            out.quality.append("unknown_app_bits")
        if out.values["diag"] & ~DIAG_KNOWN_MASK & 0xFFFF:
            out.quality.append("unknown_diag_bits")
    if any(reserved):
        out.quality.append("reserved_nonzero")
    return out


def decode_flags(value: int, flags: tuple[Flag, ...]) -> list[dict]:
    return [
        {
            "bit": f.bit,
            "name": f.name,
            "label": f.label,
            "description": f.description,
            "set": bool(value & f.mask),
            "fault": f.fault,
        }
        for f in flags
    ]


def diag_faults(diag: int) -> list[str]:
    """Names of the INA745 diagnostic faults in a DIAG_ALRT word. CNVRF is
    never a fault; MEMSTAT is one only when it is clear."""
    names = [f.name for f in DIAG_FLAGS if f.fault and diag & f.mask]
    if not diag & MEMSTAT_MASK:
        names.append("MEMSTAT")
    return names


def app_faults(app_status: int) -> list[str]:
    return [f.name for f in APP_FLAGS if app_status & f.mask]


class CommandError(ValueError):
    pass


def command_payload(opcode: int, parameter: int = 0) -> bytes:
    """Opcode, a 16-bit little-endian parameter in bytes 1-2, a reserved zero
    byte, then the "973!" signature."""
    if not 0 <= parameter <= 0xFFFF:
        raise CommandError("parameter out of range")
    return bytes((opcode, parameter & 0xFF, (parameter >> 8) & 0xFF, 0)) + SIGNATURE


def _check_node(node_id: int) -> None:
    if not isinstance(node_id, int) or not 0 <= node_id < NODE_COUNT:
        raise CommandError(f"node ID must be 0-{NODE_COUNT - 1}")


def encode_reset(node_id: int) -> tuple[int, bytes]:
    _check_node(node_id)
    return CMD_BASE + node_id, command_payload(OP_RESET_ACCUMULATORS, 0)


def encode_identify(node_id: int, duration_ms: int) -> tuple[int, bytes]:
    _check_node(node_id)
    if not 0 <= duration_ms <= IDENTIFY_MAX_MS:
        raise CommandError(f"identify duration must be 0-{IDENTIFY_MAX_MS} ms")
    return CMD_BASE + node_id, command_payload(OP_IDENTIFY, duration_ms)


def encode_sample_period(node_id: int, period_ms: int) -> tuple[int, bytes]:
    _check_node(node_id)
    if not SAMPLE_PERIOD_MIN_MS <= period_ms <= SAMPLE_PERIOD_MAX_MS:
        raise CommandError(f"sample period must be {SAMPLE_PERIOD_MIN_MS}-{SAMPLE_PERIOD_MAX_MS} ms")
    return CMD_BASE + node_id, command_payload(OP_SET_SAMPLE_PERIOD, period_ms)


def telemetry_id(msg_type: MsgType, node_id: int) -> int:
    return BASE_OF[msg_type] + node_id


# Encoders for telemetry, used by the simulator and the tests (the boards
# are the real senders).
def encode_vi(voltage_mv: int, current_ma: int) -> bytes:
    return voltage_mv.to_bytes(2, "little") + current_ma.to_bytes(2, "little", signed=True) + bytes(4)


def encode_pt(power_mw: int, temp_dc: int) -> bytes:
    return power_mw.to_bytes(4, "little") + temp_dc.to_bytes(2, "little", signed=True) + bytes(2)


def encode_acc(charge_uah: int, energy_mwh: int) -> bytes:
    return charge_uah.to_bytes(4, "little", signed=True) + energy_mwh.to_bytes(4, "little")


def encode_status(diag: int, app_status: int, fw_major: int, fw_minor: int) -> bytes:
    return diag.to_bytes(2, "little") + bytes((app_status, fw_major, fw_minor)) + bytes(3)
