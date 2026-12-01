import pytest

from juice import protocol as p


def test_ids_map_to_nodes_and_types():
    assert p.classify_id(0x200) == ("telemetry", 0, "vi")
    assert p.classify_id(0x20F) == ("telemetry", 15, "vi")
    assert p.classify_id(0x22B) == ("telemetry", 11, "pt")
    assert p.classify_id(0x243) == ("telemetry", 3, "acc")
    assert p.classify_id(0x26A) == ("telemetry", 10, "status")
    assert p.classify_id(0x105) == ("command", 5, None)
    assert p.classify_id(0x210) == ("unknown", None, None)  # gap between ranges
    assert p.classify_id(0x7FF) == ("unknown", None, None)


def test_voltage_current_signed():
    d = p.decode_frame(0x203, bytes.fromhex("2c33" "18ea" "00000000"))
    assert d.kind == "telemetry" and d.node_id == 3 and d.msg_type == "vi"
    assert d.values == {"voltage_mv": 0x332C, "current_ma": -5608}
    assert d.quality == []


def test_power_temperature():
    data = (70123).to_bytes(4, "little") + (-55).to_bytes(2, "little", signed=True) + b"\0\0"
    d = p.decode_frame(0x220, data)
    assert d.values == {"power_mw": 70123, "temp_dc": -55}


def test_accumulators_signed_charge():
    data = (-123456).to_bytes(4, "little", signed=True) + (4_000_000_000).to_bytes(4, "little")
    d = p.decode_frame(0x24F, data)
    assert d.values == {"charge_uah": -123456, "energy_mwh": 4_000_000_000}


def test_status_and_unknown_bits_are_kept():
    d = p.decode_frame(0x261, bytes((0x03, 0x08, 0x91, 1, 0, 0, 0, 0)))
    assert d.values == {"diag": 0x0803, "app_status": 0x91, "fw_major": 1, "fw_minor": 0}
    assert "unknown_app_bits" in d.quality


def test_reserved_nonzero_is_flagged_not_rejected():
    d = p.decode_frame(0x200, bytes((0, 0, 0, 0, 0, 0, 0, 1)))
    assert d.kind == "telemetry"
    assert d.quality == ["reserved_nonzero"]


@pytest.mark.parametrize(
    "kwargs,data,reason",
    [
        ({}, bytes(7), "DLC 7, expected 8"),
        ({"is_remote": True}, bytes(8), "remote frame"),
        ({"is_fd": True}, bytes(8), "CAN FD frame"),
    ],
)
def test_malformed(kwargs, data, reason):
    d = p.decode_frame(0x200, data, **kwargs)
    assert d.kind == "malformed" and d.reason == reason and d.node_id == 0


def test_extended_and_out_of_range_are_unknown():
    assert p.decode_frame(0x200, bytes(8), is_extended=True).kind == "unknown"
    assert p.decode_frame(0x300, bytes(8)).kind == "unknown"


def test_diag_faults():
    assert p.diag_faults(0x0001) == []  # MEMSTAT healthy
    assert p.diag_faults(0x0003) == []  # CNVRF is not a fault
    assert p.diag_faults(0x0000) == ["MEMSTAT"]  # MEMSTAT clear is a fault
    assert p.diag_faults(0x0C01) == ["ENERGYOF", "CHARGEOF"]
    assert p.DIAG_FAULT_MASK == 0x0EFC


def test_app_faults():
    assert p.app_faults(0x00) == []
    assert p.app_faults(0x0B) == ["SENSOR_FAULT", "DIAGNOSTIC", "RESET_FAULT"]


def test_command_payloads_match_spec_examples():
    assert p.encode_reset(3) == (0x103, bytes((0x01, 0, 0, 0, 0x39, 0x37, 0x33, 0x21)))
    assert p.encode_identify(3, 5000) == (0x103, bytes((0x02, 0x88, 0x13, 0, 0x39, 0x37, 0x33, 0x21)))
    assert p.encode_sample_period(3, 250) == (0x103, bytes((0x03, 0xFA, 0x00, 0, 0x39, 0x37, 0x33, 0x21)))


@pytest.mark.parametrize(
    "fn,args",
    [
        (p.encode_reset, (16,)),
        (p.encode_reset, (-1,)),
        (p.encode_identify, (0, 30001)),
        (p.encode_sample_period, (0, 99)),
        (p.encode_sample_period, (0, 10001)),
    ],
)
def test_command_validation(fn, args):
    with pytest.raises(p.CommandError):
        fn(*args)


def test_command_frames_seen_on_bus():
    d = p.decode_frame(0x104, p.command_payload(0x02, 1000))
    assert d.kind == "command" and d.node_id == 4 and d.values == {"opcode": 2, "param": 1000}
    bad = p.decode_frame(0x104, bytes(8))
    assert "bad_signature" in bad.quality


def test_round_trip_encoders():
    assert p.decode_frame(0x200, p.encode_vi(14400, -1200)).values == {"voltage_mv": 14400, "current_ma": -1200}
    assert p.decode_frame(0x260, p.encode_status(0x0001, 0x04, 1, 0)).values["app_status"] == 0x04
