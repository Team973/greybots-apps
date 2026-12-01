import pytest

from juice import protocol as p
from juice.commands import CommandRejected, CommandService
from juice.config import Settings
from juice.nodes import NodeManager
from juice.store import Store
from juice.transport import now_ms


class FakeTransport:
    def __init__(self, fail=None):
        self.sent = []
        self.fail = fail
        self.state = "up"

    def send(self, can_id, data):
        if self.fail:
            return self.fail
        self.sent.append((can_id, data))
        return None


@pytest.fixture
def env():
    store = Store(":memory:")
    nodes = NodeManager(Settings(), now_ms())
    t = FakeTransport()
    return CommandService(t, store, nodes), t, store, nodes


def test_identify_is_logged_and_awaits_visual(env):
    svc, t, store, nodes = env
    cmd = svc.identify(2, 3000, "Sam")
    assert t.sent == [p.encode_identify(2, 3000)]
    assert cmd["outcome"] == "awaiting_visual" and cmd["operator"] == "Sam"
    done = svc.confirm_visual(cmd["id"], True, "Sam")
    assert done["outcome"] == "observed"
    assert nodes.nodes[2].last_command["outcome"] == "observed"


def test_reset_needs_the_node_id_typed(env):
    svc, t, store, nodes = env
    with pytest.raises(CommandRejected):
        svc.reset_accumulators(4, "3", "Sam", "new battery")
    assert t.sent == []
    svc.reset_accumulators(4, "4", "Sam", "new battery")
    assert t.sent == [p.encode_reset(4)]
    events = store.events()
    assert any(e["code"] == "accumulator_reset_requested" and e["node_id"] == 4 for e in events)


def test_rate_limits(env):
    svc, t, *_ = env
    svc.identify(1, 1000)
    with pytest.raises(CommandRejected) as e:
        svc.identify(1, 1000)
    assert e.value.status == 429


def test_reset_outcome_observed(env):
    svc, t, store, nodes = env
    nodes.update(p.decode_frame(0x240, p.encode_acc(5_000_000, 70_000)), now_ms() - 1000)
    cmd = svc.reset_accumulators(0, "0", None, None)
    sent = svc.tracking[cmd["id"]].sent_ms
    nodes.update(p.decode_frame(0x240, p.encode_acc(12, 0)), sent + 900)
    nodes.update(p.decode_frame(0x260, p.encode_status(1, 0, 1, 0)), sent + 900)
    svc.check(sent + 1000)
    assert store.get_command(cmd["id"])["outcome"] == "observed"


def test_reset_fault_reported(env):
    svc, t, store, nodes = env
    cmd = svc.reset_accumulators(0, "0", None, None)
    sent = svc.tracking[cmd["id"]].sent_ms
    nodes.update(p.decode_frame(0x260, p.encode_status(1, p.APP_RESET_FAULT, 1, 0)), sent + 900)
    svc.check(sent + 1000)
    assert store.get_command(cmd["id"])["outcome"] == "reset_fault"


def test_reset_not_observed_after_timeout(env):
    svc, t, store, nodes = env
    cmd = svc.reset_accumulators(0, "0", None, None)
    sent = svc.tracking[cmd["id"]].sent_ms
    nodes.update(p.decode_frame(0x240, p.encode_acc(5_000_000, 70_000)), sent + 900)
    svc.check(sent + 1000)
    assert store.get_command(cmd["id"])["outcome"] == "awaiting"
    svc.check(sent + 7000)
    assert store.get_command(cmd["id"])["outcome"] == "not_observed"


def test_sample_period_outcome_from_cadence(env):
    svc, t, store, nodes = env
    cmd = svc.set_sample_period(5, 250)
    sent = svc.tracking[cmd["id"]].sent_ms
    for i in range(8):
        nodes.update(p.decode_frame(0x205, p.encode_vi(13000, 1000)), sent + 300 + i * 250)
    svc.check(sent + 2500)
    got = store.get_command(cmd["id"])
    assert got["outcome"] == "observed", got
    assert nodes.nodes[5].requested_period_ms == 250


def test_send_failure_is_recorded(env):
    svc, t, store, nodes = env
    t.fail = "No buffer space available"
    with pytest.raises(CommandRejected):
        svc.identify(3, 1000)
    cmd = store.commands()[0]
    assert cmd["send_ok"] == 0 and cmd["outcome"] == "send_failed"
