"""SQLite persistence.

Writes go through one writer thread fed by a bounded queue, so the CAN
receive path never waits on the disk. Reads use their own connection (WAL
mode lets them run alongside the writer). Timestamps are UTC milliseconds
since the epoch.
"""

from __future__ import annotations

import json
import logging
import queue
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Iterable

log = logging.getLogger(__name__)

# Each entry upgrades the schema by one version. Never edit a shipped entry;
# add a new one.
MIGRATIONS: list[str] = [
    """
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

    -- Telemetry: the raw frame and its decoded values. Columns that don't
    -- apply to a message type are NULL.
    CREATE TABLE samples (
        id INTEGER PRIMARY KEY,
        ts_ms INTEGER NOT NULL,
        node_id INTEGER NOT NULL,
        can_id INTEGER NOT NULL,
        msg_type TEXT NOT NULL,
        raw BLOB NOT NULL,
        voltage_mv INTEGER, current_ma INTEGER,
        power_mw INTEGER, temp_dc INTEGER,
        charge_uah INTEGER, energy_mwh INTEGER,
        diag INTEGER, app_status INTEGER, fw_major INTEGER, fw_minor INTEGER,
        firmware TEXT,      -- the node's last known firmware version
        quality TEXT        -- comma-separated oddities, e.g. reserved_nonzero
    );
    CREATE INDEX samples_node_type_ts ON samples (node_id, msg_type, ts_ms);
    CREATE INDEX samples_ts ON samples (ts_ms);

    -- A status snapshot whenever a node's diagnostic word, status byte or
    -- firmware version changes (and the first one seen per run).
    CREATE TABLE status_snapshots (
        id INTEGER PRIMARY KEY,
        ts_ms INTEGER NOT NULL,
        node_id INTEGER NOT NULL,
        diag INTEGER NOT NULL,
        app_status INTEGER NOT NULL,
        fw_major INTEGER NOT NULL,
        fw_minor INTEGER NOT NULL,
        diag_faults TEXT NOT NULL,   -- JSON list of fault names
        app_faults TEXT NOT NULL
    );
    CREATE INDEX status_snapshots_node_ts ON status_snapshots (node_id, ts_ms);

    -- Every command this Pi sends, written before it goes on the bus, then
    -- updated with the send result and what was observed afterwards.
    CREATE TABLE commands (
        id INTEGER PRIMARY KEY,
        ts_ms INTEGER NOT NULL,
        node_id INTEGER NOT NULL,
        opcode INTEGER NOT NULL,
        name TEXT NOT NULL,
        param INTEGER NOT NULL,
        can_id INTEGER NOT NULL,
        raw BLOB NOT NULL,
        operator TEXT,
        reason TEXT,
        send_ok INTEGER,            -- NULL until sent
        send_error TEXT,
        outcome TEXT NOT NULL,      -- pending, awaiting, observed, not_observed, ...
        outcome_ts_ms INTEGER,
        outcome_detail TEXT
    );
    CREATE INDEX commands_node_ts ON commands (node_id, ts_ms);

    -- System events: interface state, nodes appearing and going quiet,
    -- alerts raised and cleared, startup and shutdown.
    CREATE TABLE events (
        id INTEGER PRIMARY KEY,
        ts_ms INTEGER NOT NULL,
        level TEXT NOT NULL,        -- info, warning, critical
        code TEXT NOT NULL,
        node_id INTEGER,
        message TEXT NOT NULL,
        detail TEXT                 -- JSON
    );
    CREATE INDEX events_ts ON events (ts_ms);

    -- Malformed and unknown frames (rate-limited), kept raw for diagnosis.
    CREATE TABLE bad_frames (
        id INTEGER PRIMARY KEY,
        ts_ms INTEGER NOT NULL,
        can_id INTEGER NOT NULL,
        is_extended INTEGER NOT NULL,
        is_remote INTEGER NOT NULL,
        dlc INTEGER NOT NULL,
        raw BLOB NOT NULL,
        kind TEXT NOT NULL,
        reason TEXT
    );
    CREATE INDEX bad_frames_ts ON bad_frames (ts_ms);

    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    """,
]

SAMPLE_COLUMNS = (
    "voltage_mv",
    "current_ma",
    "power_mw",
    "temp_dc",
    "charge_uah",
    "energy_mwh",
    "diag",
    "app_status",
    "fw_major",
    "fw_minor",
)

# Fields the history API can chart, and the message type each comes from.
SERIES_FIELDS = {
    "voltage_mv": "vi",
    "current_ma": "vi",
    "power_mw": "pt",
    "temp_dc": "pt",
    "charge_uah": "acc",
    "energy_mwh": "acc",
}


def connect(path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(path, check_same_thread=False, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def migrate(conn: sqlite3.Connection) -> int:
    version = conn.execute("PRAGMA user_version").fetchone()[0]
    for i in range(version, len(MIGRATIONS)):
        log.info("migrating database to version %d", i + 1)
        conn.executescript("BEGIN;" + MIGRATIONS[i] + f"; PRAGMA user_version = {i + 1}; COMMIT;")
    return len(MIGRATIONS)


class Store:
    def __init__(self, path: str, queue_size: int = 50_000) -> None:
        self.path = path
        if path != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._write = connect(path)
        migrate(self._write)
        self._read = self._write if path == ":memory:" else connect(path)
        self._read_lock = threading.Lock()
        self._q: queue.Queue[tuple[str, tuple] | None] = queue.Queue(maxsize=queue_size)
        self.dropped = 0
        self.written = 0
        self._thread = threading.Thread(target=self._run, name="juice-store", daemon=True)
        self._started = False

    # --- writer thread -----------------------------------------------------

    def start(self) -> None:
        if not self._started:
            self._started = True
            self._thread.start()

    def close(self) -> None:
        if self._started:
            self._q.put(None)
            self._thread.join(timeout=10)
        self._write.close()
        if self._read is not self._write:
            self._read.close()

    def _run(self) -> None:
        while True:
            item = self._q.get()
            if item is None:
                return
            batch = [item]
            # Group whatever else is queued into one transaction.
            while len(batch) < 2000:
                try:
                    nxt = self._q.get_nowait()
                except queue.Empty:
                    break
                if nxt is None:
                    self._apply(batch)
                    return
                batch.append(nxt)
            self._apply(batch)

    def _apply(self, batch: list[tuple[str, tuple]]) -> None:
        try:
            with self._write:
                for sql, params in batch:
                    self._write.execute(sql, params)
            self.written += len(batch)
        except sqlite3.Error:
            log.exception("database write failed; %d rows lost", len(batch))
            self.dropped += len(batch)

    def _enqueue(self, sql: str, params: tuple) -> None:
        if not self._started:
            with self._write:
                self._write.execute(sql, params)
            return
        try:
            self._q.put_nowait((sql, params))
        except queue.Full:
            self.dropped += 1

    def flush(self, timeout: float = 5.0) -> None:
        """Wait until queued writes are applied (for tests and shutdown)."""
        deadline = time.monotonic() + timeout
        while self._started and not self._q.empty() and time.monotonic() < deadline:
            time.sleep(0.01)
        time.sleep(0.02)

    @property
    def backlog(self) -> int:
        return self._q.qsize()

    # --- writes ------------------------------------------------------------

    def add_sample(
        self,
        ts_ms: int,
        node_id: int,
        can_id: int,
        msg_type: str,
        raw: bytes,
        values: dict[str, int],
        firmware: str | None,
        quality: Iterable[str],
    ) -> None:
        cols = [values.get(c) for c in SAMPLE_COLUMNS]
        self._enqueue(
            "INSERT INTO samples (ts_ms, node_id, can_id, msg_type, raw, "
            + ", ".join(SAMPLE_COLUMNS)
            + ", firmware, quality) VALUES (?, ?, ?, ?, ?"
            + ", ?" * len(SAMPLE_COLUMNS)
            + ", ?, ?)",
            (ts_ms, node_id, can_id, msg_type, raw, *cols, firmware, ",".join(sorted(quality)) or None),
        )

    def add_status_snapshot(self, ts_ms: int, node_id: int, values: dict[str, int], diag_faults: list[str], app_faults: list[str]) -> None:
        self._enqueue(
            "INSERT INTO status_snapshots (ts_ms, node_id, diag, app_status, fw_major, fw_minor, diag_faults, app_faults)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                ts_ms,
                node_id,
                values["diag"],
                values["app_status"],
                values["fw_major"],
                values["fw_minor"],
                json.dumps(diag_faults),
                json.dumps(app_faults),
            ),
        )

    def add_event(self, ts_ms: int, level: str, code: str, node_id: int | None, message: str, detail: dict | None = None) -> None:
        self._enqueue(
            "INSERT INTO events (ts_ms, level, code, node_id, message, detail) VALUES (?, ?, ?, ?, ?, ?)",
            (ts_ms, level, code, node_id, message, json.dumps(detail) if detail else None),
        )

    def add_bad_frame(self, ts_ms: int, can_id: int, is_extended: bool, is_remote: bool, raw: bytes, kind: str, reason: str | None) -> None:
        self._enqueue(
            "INSERT INTO bad_frames (ts_ms, can_id, is_extended, is_remote, dlc, raw, kind, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (ts_ms, can_id, int(is_extended), int(is_remote), len(raw), raw, kind, reason),
        )

    # Commands are written synchronously: the row must exist before the
    # frame goes on the bus, and the caller needs its id.
    def insert_command(self, ts_ms: int, node_id: int, opcode: int, name: str, param: int, can_id: int, raw: bytes, operator: str | None, reason: str | None) -> int:
        with self._read_lock, self._read:
            cur = self._read.execute(
                "INSERT INTO commands (ts_ms, node_id, opcode, name, param, can_id, raw, operator, reason, outcome)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')",
                (ts_ms, node_id, opcode, name, param, can_id, raw, operator, reason),
            )
            return int(cur.lastrowid)

    def update_command(self, command_id: int, **fields: Any) -> None:
        allowed = {"send_ok", "send_error", "outcome", "outcome_ts_ms", "outcome_detail"}
        keys = [k for k in fields if k in allowed]
        if not keys:
            return
        with self._read_lock, self._read:
            self._read.execute(
                f"UPDATE commands SET {', '.join(k + ' = ?' for k in keys)} WHERE id = ?",
                (*[fields[k] for k in keys], command_id),
            )

    def save_settings(self, data: dict) -> None:
        with self._read_lock, self._read:
            self._read.execute(
                "INSERT INTO settings (key, value) VALUES ('operator', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (json.dumps(data),),
            )

    def load_settings(self) -> dict | None:
        row = self._query_one("SELECT value FROM settings WHERE key = 'operator'")
        return json.loads(row["value"]) if row else None

    def prune(self, before_ms: int) -> int:
        with self._read_lock, self._read:
            n = self._read.execute("DELETE FROM samples WHERE ts_ms < ?", (before_ms,)).rowcount
            n += self._read.execute("DELETE FROM bad_frames WHERE ts_ms < ?", (before_ms,)).rowcount
        return n

    # --- reads -------------------------------------------------------------

    def _query(self, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
        with self._read_lock:
            return self._read.execute(sql, params).fetchall()

    def _query_one(self, sql: str, params: tuple = ()) -> sqlite3.Row | None:
        with self._read_lock:
            return self._read.execute(sql, params).fetchone()

    def series(self, node_id: int, fields: list[str], from_ms: int, to_ms: int, max_points: int = 600) -> dict[str, list]:
        """Time series for the chart: bucket averages, so a long range stays
        a sensible number of points. Fields must come from one message type
        per query, so this runs one query per type."""
        out: dict[str, list] = {}
        span = max(1, to_ms - from_ms)
        bucket = max(1, span // max(1, max_points))
        by_type: dict[str, list[str]] = {}
        for f in fields:
            if f not in SERIES_FIELDS:
                raise ValueError(f"unknown field {f}")
            by_type.setdefault(SERIES_FIELDS[f], []).append(f)
        for mtype, cols in by_type.items():
            rows = self._query(
                "SELECT (ts_ms / ?) * ? AS t, "
                + ", ".join(f"AVG({c}) AS {c}" for c in cols)
                + " FROM samples WHERE node_id = ? AND msg_type = ? AND ts_ms BETWEEN ? AND ? GROUP BY t ORDER BY t",
                (bucket, bucket, node_id, mtype, from_ms, to_ms),
            )
            for c in cols:
                out[c] = [[r["t"], None if r[c] is None else round(r[c], 2)] for r in rows]
        return out

    def export_rows(self, node_ids: list[int] | None, from_ms: int, to_ms: int) -> Iterable[sqlite3.Row]:
        sql = "SELECT * FROM samples WHERE ts_ms BETWEEN ? AND ?"
        params: list[Any] = [from_ms, to_ms]
        if node_ids:
            sql += f" AND node_id IN ({', '.join('?' * len(node_ids))})"
            params += node_ids
        sql += " ORDER BY ts_ms, node_id"
        # A separate connection, so a long export doesn't hold the read lock.
        conn = connect(self.path) if self.path != ":memory:" else self._read
        try:
            cur = conn.execute(sql, params)
            while True:
                rows = cur.fetchmany(1000)
                if not rows:
                    break
                yield from rows
        finally:
            if conn is not self._read:
                conn.close()

    def events(self, limit: int = 200, before_id: int | None = None, node_id: int | None = None, level: str | None = None) -> list[dict]:
        sql = "SELECT * FROM events WHERE 1 = 1"
        params: list[Any] = []
        if before_id:
            sql += " AND id < ?"
            params.append(before_id)
        if node_id is not None:
            sql += " AND node_id = ?"
            params.append(node_id)
        if level:
            sql += " AND level = ?"
            params.append(level)
        sql += " ORDER BY id DESC LIMIT ?"
        params.append(limit)
        return [
            {**dict(r), "detail": json.loads(r["detail"]) if r["detail"] else None}
            for r in self._query(sql, tuple(params))
        ]

    def commands(self, limit: int = 200, node_id: int | None = None) -> list[dict]:
        sql = "SELECT * FROM commands"
        params: list[Any] = []
        if node_id is not None:
            sql += " WHERE node_id = ?"
            params.append(node_id)
        sql += " ORDER BY id DESC LIMIT ?"
        params.append(limit)
        return [{**dict(r), "raw": bytes(r["raw"]).hex(" ")} for r in self._query(sql, tuple(params))]

    def get_command(self, command_id: int) -> dict | None:
        r = self._query_one("SELECT * FROM commands WHERE id = ?", (command_id,))
        return None if r is None else {**dict(r), "raw": bytes(r["raw"]).hex(" ")}

    def bad_frames(self, limit: int = 200) -> list[dict]:
        return [
            {**dict(r), "raw": bytes(r["raw"]).hex(" ")}
            for r in self._query("SELECT * FROM bad_frames ORDER BY id DESC LIMIT ?", (limit,))
        ]

    def status_snapshots(self, node_id: int, limit: int = 100) -> list[dict]:
        return [
            {**dict(r), "diag_faults": json.loads(r["diag_faults"]), "app_faults": json.loads(r["app_faults"])}
            for r in self._query(
                "SELECT * FROM status_snapshots WHERE node_id = ? ORDER BY id DESC LIMIT ?", (node_id, limit)
            )
        ]

    def size_bytes(self) -> int | None:
        if self.path == ":memory:":
            return None
        total = 0
        for suffix in ("", "-wal", "-shm"):
            p = Path(self.path + suffix)
            if p.exists():
                total += p.stat().st_size
        return total
