"""The nightly TBA sync writes to (and deletes from) the live database, so
these run it against stand-ins for both and check exactly what it changes."""

import datetime

import pytest

import event_info
import match_schedule


class FakeQuery:
    def __init__(self, db, table):
        self.db, self.table, self.calls = db, table, []

    def __getattr__(self, name):
        def call(*args):
            self.calls.append((name, *args))
            return self

        return call

    def execute(self):
        self.db.executed.append((self.table, self.calls))
        reads = self.calls[0][0] == "select"
        return type("Result", (), {"data": self.db.rows.get(self.table, []) if reads else []})


class FakeDatabase:
    def __init__(self):
        self.rows, self.executed = {}, []

    def table(self, name):
        return FakeQuery(self, name)

    def rpc(self, name, args):
        return FakeQuery(self, name).call(args)

    def writes(self, table, method):
        """The first argument of each `method` call made on a table."""
        return [calls[0][1:] for name, calls in self.executed if name == table and calls[0][0] == method]


class Response:
    def __init__(self, body, status_code=200):
        self.body, self.status_code = body, status_code

    def json(self):
        return self.body


@pytest.fixture
def db(monkeypatch):
    database = FakeDatabase()
    for module in (event_info, match_schedule):
        monkeypatch.setattr(module, "create_supabase_client", lambda credentials: database)
    return database


@pytest.fixture
def tba(monkeypatch):
    responses = {}

    class Client:
        def __init__(self, base_url, api_key):
            pass

        def get_data(self, path):
            return responses[path]

    for module in (event_info, match_schedule):
        monkeypatch.setattr(module, "TBAClient", Client)
    return responses


CREDS = {"base_url": "", "api_key": ""}


def match(key, red, blue):
    return {
        "key": key, "comp_level": "qm", "set_number": 1, "match_number": 1,
        "alliances": {"red": {"team_keys": red}, "blue": {"team_keys": blue}},
    }


@pytest.mark.parametrize("key, number", [("frc973", "973"), ("frc973b", "973B"), ("frc0", None), ("frc", None), ("973", None), (None, None)])
def test_team_number_from_key(key, number):
    assert match_schedule._team_number_from_key(key) == number
    assert event_info._team_number_from_key(key) == number


def test_schedule_is_replaced_for_that_event_only(db, tba):
    tba["/event/2026cc/matches/simple"] = Response([match("2026cc_qm1", ["frc973", "frc254", "frc1"], ["frc973B"])])
    match_schedule.update_match_schedule_for_event({}, CREDS, "2026cc")

    delete, insert = db.executed
    assert delete == ("Match", [("delete",), ("eq", "event_id", "2026cc")])
    assert insert[1] == [("insert", [{
        "key": "2026cc_qm1", "event_id": "2026cc", "comp_level": "qm", "set_number": 1, "match_number": 1,
        "red1": "973", "red2": "254", "red3": "1", "blue1": "973B", "blue2": None, "blue3": None,
    }])]


@pytest.mark.parametrize("response", [Response([], 500), Response({"Error": "no such event"})])
def test_schedule_is_kept_when_tba_fails(db, tba, response):
    tba["/event/2026cc/matches/simple"] = response
    match_schedule.update_match_schedule_for_event({}, CREDS, "2026cc")
    assert db.executed == []


def sync_teams(db, tba, teams, remap=None, existing=(), status=200):
    tba["/event/2026cc/teams"] = Response(teams)
    tba["/event/2026cc"] = Response({"remap_teams": remap}, status)
    db.rows["Team"] = list(existing)
    event_info.update_team_info_for_event({}, CREDS, "2026cc")
    return {row["team_number"]: row for (row,) in db.writes("Team", "upsert")}


def deleted_keys(db):
    return [calls[1] for name, calls in db.executed if name == "Team" and calls[0][0] == "delete"]


def test_teams_are_published_and_dropped_ones_removed(db, tba):
    existing = [{"key": "2026cc_973", "team_number": "973"}, {"key": "2026cc_1", "team_number": "1"}]
    teams = sync_teams(db, tba, [{"team_number": 973, "nickname": "Greybots"}], existing=existing)
    assert teams == {"973": {"event_id": "2026cc", "name": "Greybots", "team_number": "973", "key": "2026cc_973"}}
    assert deleted_keys(db) == [("in_", "key", ["2026cc_1"])]
    # Teams added by hand are never up for removal.
    [select] = [calls for name, calls in db.executed if name == "Team" and calls[0][0] == "select"]
    assert ("eq", "custom", False) in select and ("eq", "event_id", "2026cc") in select


def test_b_teams_replace_their_placeholders(db, tba):
    listed = [{"team_number": 973, "nickname": "Greybots"}, {"team_number": 9973, "nickname": "Placeholder"}]
    remap = {"frc9973": "frc973B", "frc9974": "frc254B"}
    teams = sync_teams(db, tba, listed, remap=remap)
    assert {number: row["name"] for number, row in teams.items()} == {"973": "Greybots", "973B": "Greybots (B)", "254B": "Team 254B"}
    assert db.writes("remap_event_teams", "call") == [({"p_event_id": "2026cc", "p_remap": remap},)]


@pytest.mark.parametrize("teams, status", [([], 200), ({"Error": "no such event"}, 200), ([{"team_number": 973, "nickname": "Greybots"}], 500)])
def test_nothing_is_removed_without_a_team_list(db, tba, teams, status):
    sync_teams(db, tba, teams, existing=[{"key": "2026cc_1", "team_number": "1"}], status=status)
    assert deleted_keys(db) == []


def test_events_for_this_year_and_next(db, tba):
    year = datetime.date.today().year
    dates = {"start_date": "2026-03-01", "end_date": "2026-03-03"}
    tba[f"/team/frc973/events/{year}"] = Response([{"key": "a", "short_name": "", "name": "Long name", **dates}, {"key": "undated"}])
    tba[f"/team/frc973/events/{year + 1}"] = Response({"Error": "invalid year"})
    event_info.update_event_info_for_team({}, CREDS, 973)
    assert db.writes("Event", "upsert") == [({"event_id": "a", "name": "Long name", **dates},)]
